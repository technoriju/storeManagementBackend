import { Injectable, NotFoundException, BadRequestException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { CreateSaleDto } from "./dto/create-sale.dto";
import { UpdateSaleDto } from "./dto/update-sale.dto";
import { recalculateCustomerBalance } from "../customers/customers.service";
import {
  applyStockDelta,
  isStockedStatus,
  round4,
  strictStockEnabled,
} from "../inventory/stock-ledger.helper";

@Injectable()
export class SalesService {
  constructor(private prisma: PrismaService) {}

  async create(createSaleDto: CreateSaleDto) {
    const { items, paymentAmount, paymentMethod, balanceAdjustment, clientRequestId, ...saleData } = createSaleDto as any;

    // Basic server-side sanity checks (amounts are still supplied by the client, see audit BUG-10)
    if (!Array.isArray(items) || items.length === 0) {
      throw new BadRequestException("A sale must contain at least one item");
    }
    for (const it of items) {
      if (!(Number(it.quantity) > 0)) throw new BadRequestException("Item quantity must be greater than zero");
      if (Number(it.unitPrice) < 0 || Number(it.total) < 0) throw new BadRequestException("Item price/total cannot be negative");
    }
    for (const k of ["grandTotal", "subTotal", "paid", "due", "paymentAmount"]) {
      const v = k === "paymentAmount" ? paymentAmount : (saleData as any)[k];
      if (v !== undefined && v !== null && Number(v) < 0) {
        throw new BadRequestException(`${k} cannot be negative`);
      }
    }

    // Idempotency: a retried request with the same clientRequestId returns the sale already created
    if (clientRequestId) {
      const already = await this.prisma.sale.findFirst({ where: { clientRequestId, deletedAt: null } });
      if (already) {
        try {
          return await this.findOne(already.id);
        } catch (_) {
          return this.formatSale(already);
        }
      }
    }

    let created: any;
    try {
    created = await this.prisma.$transaction(async (tx) => {
      // 1. Resolve product units and quantities
      const resolvedItems: any[] = [];
      for (const item of items) {
        const prodId = BigInt(item.productId);
        const product = await tx.product.findUnique({
          where: { id: prodId },
          include: { productUnits: true },
        });
        if (!product) throw new NotFoundException(`Product ${item.productId} not found`);

        let targetFactor = 1;
          if ((item as any).unitType === 'base') {
            targetFactor = Number((item as any).conversionRate || 1);
          } else if ((item as any).unitType === 'sub') {
            targetFactor = 1;
          }

          let puId = item.productUnitId ? BigInt(item.productUnitId) : null;
          let pu = puId ? await tx.productUnit.findUnique({ where: { id: puId } }) : null;

          if (!pu && (item as any).unitType) {
            // Find or create product unit that matches targetFactor
            pu = product.productUnits?.find(u => Number(u.conversionFactor) === targetFactor)
              || product.productUnits?.find(u => u.unitId === (product.baseUnitId || 1))
              || (product.productUnits && product.productUnits.length > 0 ? product.productUnits[0] : null);
            if (!pu) {
              const targetUnitId = product.baseUnitId || 1;
              const existingUnit = await tx.productUnit.findFirst({
                where: { productId: product.id, unitId: targetUnitId },
              });
              if (existingUnit) {
                pu = existingUnit;
              } else {
                try {
                  pu = await tx.productUnit.create({
                    data: {
                      productId: product.id,
                      unitId: targetUnitId,
                      conversionFactor: targetFactor,
                    },
                  });
                } catch {
                  pu = await tx.productUnit.findFirst({
                    where: { productId: product.id, unitId: targetUnitId },
                  });
                }
              }
            }
            puId = pu ? pu.id : null;
          } else if (!pu) {
            if (product.defaultSalesUnitId) {
              pu = await tx.productUnit.findUnique({ where: { id: product.defaultSalesUnitId } });
            } else if (product.productUnits && product.productUnits.length > 0) {
              pu = product.productUnits[0];
            } else {
              const targetUnitId = product.baseUnitId || 1;
              const existingUnit = await tx.productUnit.findFirst({
                where: { productId: product.id, unitId: targetUnitId },
              });
              if (existingUnit) {
                pu = existingUnit;
              } else {
                try {
                  pu = await tx.productUnit.create({
                    data: {
                      productId: product.id,
                      unitId: targetUnitId,
                      conversionFactor: 1,
                    },
                  });
                } catch {
                  pu = await tx.productUnit.findFirst({
                    where: { productId: product.id, unitId: targetUnitId },
                  });
                }
              }
            }
            puId = pu ? pu.id : null;
          }

          const conversionFactor = pu ? Number(pu.conversionFactor || 1) : targetFactor;
          const baseQuantity = Number(item.quantity) * conversionFactor;

        resolvedItems.push({
          ...item,
          productId: prodId,
          productUnitId: puId,
          unitId: pu?.unitId ?? (product.baseUnitId || 1),
          baseQuantity,
          unit: (item as any).unit || (item as any).unitName || null,
          unitType: (item as any).unitType || 'base',
          conversionRate: (item as any).conversionRate ? Number((item as any).conversionRate) : null,
        });
      }

      // 2. Resolve & validate optional foreign key IDs to prevent FK constraint violations
      let resolvedWarehouseId: number | null = null;
      if (saleData.warehouseId) {
        const wh = await tx.warehouse.findUnique({ where: { id: saleData.warehouseId } });
        if (wh) {
          resolvedWarehouseId = wh.id;
        } else {
          const defaultWh = await tx.warehouse.findFirst();
          resolvedWarehouseId = defaultWh ? defaultWh.id : null;
        }
      } else {
        const defaultWh = await tx.warehouse.findFirst();
        resolvedWarehouseId = defaultWh ? defaultWh.id : null;
      }

      let resolvedBranchId: number | null = null;
      if (saleData.branchId) {
        const br = await tx.branch.findUnique({ where: { id: saleData.branchId } });
        resolvedBranchId = br ? br.id : null;
      }

      let resolvedCustomerId: number | null = null;
      if (saleData.customerId) {
        const cust = await tx.customer.findUnique({ where: { id: saleData.customerId } });
        resolvedCustomerId = cust ? cust.id : null;
      }

      const grandTotalNum = Number(saleData.grandTotal || 0);
      const paidVal = saleData.paid !== undefined ? Number(saleData.paid) : Number(paymentAmount || 0);
      const dueVal = saleData.due !== undefined ? Number(saleData.due) : Math.max(0, grandTotalNum - paidVal);
      let payStatus = saleData.paymentStatus;
      if (!payStatus) {
        if (paidVal >= grandTotalNum && grandTotalNum > 0) payStatus = "Paid";
        else if (paidVal > 0) payStatus = "Partial";
        else payStatus = "Unpaid";
      }

      // 3. Create Sale
      const sale = await tx.sale.create({
        data: {
          invoiceNumber: saleData.invoiceNumber,
          clientRequestId: clientRequestId || null,
          saleDate: new Date(saleData.saleDate),
          status: saleData.status || "COMPLETED",
          subTotal: Number(saleData.subTotal || 0),
          taxTotal: Number(saleData.taxTotal || 0),
          discountTotal: Number(saleData.discountTotal || 0),
          grandTotal: grandTotalNum,
          paid: paidVal,
          due: dueVal,
          previousDue: saleData.previousDue !== undefined ? Number(saleData.previousDue) : 0,
          advancePayment: saleData.advancePayment !== undefined ? Number(saleData.advancePayment) : 0,
          showPreviousBalance: Boolean(saleData.showPreviousBalance),
          paymentStatus: payStatus,
          notes: saleData.notes || null,
          branchId: resolvedBranchId,
          warehouseId: resolvedWarehouseId,
          customerId: resolvedCustomerId,
          items: {
            create: resolvedItems.map((item) => ({
              productId: item.productId,
              productUnitId: item.productUnitId,
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              discount: item.discount || 0,
              taxAmount: item.taxAmount || 0,
              total: item.total,
              unit: item.unit || item.unitName || null,
              unitType: item.unitType || 'base',
              conversionRate: item.conversionRate ? Number(item.conversionRate) : null,
            })),
          },
        },
        include: { items: true },
      });

      // 4. Handle Stock Updates. Stock only moves for stocked statuses (COMPLETED); a
      //    Pending/Ordered sale must not reserve or deduct stock (it is applied on the status update).
      if (resolvedWarehouseId && isStockedStatus(sale.status)) {
        for (const item of resolvedItems) {
          // Atomic decrement (no read-modify-write). Rejects negative stock only if STRICT_STOCK=true.
          await applyStockDelta(tx, {
            productId: item.productId,
            warehouseId: resolvedWarehouseId,
            delta: -item.baseQuantity,
            strict: strictStockEnabled(),
          });

          // Create StockTransaction
          await tx.stockTransaction.create({
            data: {
              productId: item.productId,
              warehouseId: resolvedWarehouseId,
              transactionType: "SALE",
              referenceId: `SALE-${sale.id}`,
              unitId: item.unitId,
              unitQuantity: -item.quantity,
              baseQuantity: -item.baseQuantity,
            },
          });
        }

        for (const item of resolvedItems) {
          try {
            await tx.product.update({
              where: { id: item.productId },
              data: { version: { increment: 1 }, updatedAt: new Date() },
            });
          } catch (_) {}
        }
      }

      // 5. Handle Advance Allocation & Payment
      const advPaymentVal = saleData.advancePayment !== undefined ? Number(saleData.advancePayment) : 0;
      const isAdvanceApplied = Boolean(saleData.showPreviousBalance && advPaymentVal > 0);
      const advUsed = isAdvanceApplied ? Math.min(advPaymentVal, grandTotalNum) : 0;

      // Allocate existing unallocated customer payments towards this sale for advUsed
      let remainingAdvToAllocate = advUsed;
      if (resolvedCustomerId && remainingAdvToAllocate > 0) {
        const unallocatedPayments = await tx.payment.findMany({
          where: {
            customerId: resolvedCustomerId,
            deletedAt: null,
            type: { in: ["receive", "received"] },
            salePayments: { none: {} },
          },
          orderBy: { id: "asc" },
        });

        for (const p of unallocatedPayments) {
          if (remainingAdvToAllocate <= 0) break;
          const pAmt = Number(p.amount);
          if (pAmt <= remainingAdvToAllocate) {
            await tx.salePayment.create({
              data: {
                saleId: sale.id,
                paymentId: p.id,
              },
            });
            remainingAdvToAllocate = Number((remainingAdvToAllocate - pAmt).toFixed(2));
          } else {
            const consumed = remainingAdvToAllocate;
            const remainder = Number((pAmt - consumed).toFixed(2));

            await tx.payment.update({
              where: { id: p.id },
              data: { amount: consumed },
            });
            await tx.salePayment.create({
              data: {
                saleId: sale.id,
                paymentId: p.id,
              },
            });

            await tx.payment.create({
              data: {
                paymentDate: p.paymentDate,
                amount: remainder,
                paymentMethod: p.paymentMethod,
                referenceNumber: p.referenceNumber,
                type: p.type,
                notes: p.notes,
                customerId: resolvedCustomerId,
              },
            });

            remainingAdvToAllocate = 0;
          }
        }
      }

      // Fresh cash payment received (excluding applied advance)
      const targetPay = paymentAmount !== undefined && Number(paymentAmount) > 0 ? Number(paymentAmount) : Number(paidVal || 0);
      const validPayAmount = Math.max(0, targetPay - advUsed);
      if (validPayAmount > 0) {
        const payment = await tx.payment.create({
          data: {
            paymentDate: new Date(),
            amount: validPayAmount,
            paymentMethod: paymentMethod || "CASH",
            referenceNumber: sale.invoiceNumber,
            type: "receive",
            customerId: resolvedCustomerId,
          },
        });

        await tx.salePayment.create({
          data: {
            saleId: sale.id,
            paymentId: payment.id,
          },
        });
      }

      // Record explicit customer balance adjustment if manual previous due was applied
      let adjDelta = balanceAdjustment !== undefined ? Number(balanceAdjustment) : 0;
      if (resolvedCustomerId && Boolean(saleData.showPreviousBalance)) {
        if (balanceAdjustment === undefined) {
          const currentCust: any = await (tx as any).customer.findUnique({
            where: { id: resolvedCustomerId },
            select: { outstandingBalance: true },
          });
          const priorBal = Number(currentCust?.outstandingBalance || 0);
          const enteredPrev = Number(saleData.previousDue || 0) - Number(saleData.advancePayment || 0);
          adjDelta = Number((enteredPrev - priorBal).toFixed(2));
        }

        if (Math.abs(adjDelta) > 0.001) {
          await tx.payment.create({
            data: {
              paymentDate: new Date(),
              amount: Math.abs(adjDelta),
              paymentMethod: "adjustment",
              referenceNumber: sale.invoiceNumber,
              type: adjDelta > 0 ? "pay" : "receive",
              notes: `Mutual balance adjustment (${adjDelta > 0 ? "+" : "-"}₹${Math.abs(adjDelta).toFixed(2)}) on ${sale.invoiceNumber}`,
              customerId: resolvedCustomerId,
            },
          });
        }
      }

      // Update customer outstandingBalance directly in DB transaction using ledger recalculation
      if (resolvedCustomerId) {
        await recalculateCustomerBalance(tx, resolvedCustomerId);
      }

      return sale;
    });
    } catch (err: any) {
      // Two identical requests raced: return the sale that won
      if (clientRequestId && err?.code === "P2002") {
        const winner = await this.prisma.sale.findFirst({ where: { clientRequestId, deletedAt: null } });
        if (winner) return this.findOne(winner.id);
      }
      throw err;
    }

    try {
      return await this.findOne(created.id);
    } catch (_) {
      return this.formatSale(created);
    }
  }

  private readonly saleInclude = {
    customer: true,
    warehouse: true,
    branch: true,
    items: {
      include: {
        product: {
          include: {
            baseUnit: true,
            subUnit: true,
            brand: true,
            category: true,
            subCategory: true,
          },
        },
        productUnit: {
          include: {
            unit: true,
          },
        },
      },
    },
    payments: { include: { payment: true } },
  };

  private formatSale(sale: any) {
    if (!sale) return sale;
    if (!sale.items || !Array.isArray(sale.items)) return sale;

    const formattedItems = sale.items.map((item: any) => {
      if (!item.product) return item;
      const prod = item.product;
      const unitName = prod.baseUnit?.name ?? null;
      const brandName = prod.brand?.name ?? null;
      const subUnitName = prod.subUnit?.name ?? null;
      const categoryName = prod.category?.name ?? null;
      const subCategoryName = prod.subCategory?.name ?? null;

      const cRate = Number(item.conversionRate ?? prod.conversionRate ?? item.productUnit?.conversionFactor ?? 1);
      const baseRef = Number(prod.wholesalePrice || prod.retailPrice || 0);
      const subRef = cRate > 0 ? baseRef / cRate : baseRef;
      const uPrice = Number(item.unitPrice || 0);
      const isPriceCloserToSub = Boolean(cRate > 1 && subUnitName && baseRef > 0 && Math.abs(uPrice - subRef) < Math.abs(uPrice - baseRef));

      let effectiveUnit = item.unit || item.unitName || null;
      let effectiveUnitType: 'base' | 'sub' | null = null;

      if (effectiveUnit) {
        if (subUnitName && effectiveUnit.trim().toLowerCase() === subUnitName.trim().toLowerCase()) {
          effectiveUnitType = 'sub';
        } else if (unitName && effectiveUnit.trim().toLowerCase() === unitName.trim().toLowerCase()) {
          effectiveUnitType = isPriceCloserToSub ? 'sub' : 'base';
          if (isPriceCloserToSub && subUnitName) effectiveUnit = subUnitName;
        } else {
          effectiveUnitType = isPriceCloserToSub ? 'sub' : ((item.unitType === 'base' || item.unitType === 'sub') ? item.unitType : 'base');
          if (effectiveUnitType === 'sub' && subUnitName && !effectiveUnit) effectiveUnit = subUnitName;
        }
      } else {
        effectiveUnitType = isPriceCloserToSub ? 'sub' : ((item.unitType === 'base' || item.unitType === 'sub') ? item.unitType : 'base');
        effectiveUnit = effectiveUnitType === 'sub' ? (subUnitName || 'Pcs') : (unitName || 'Unit');
      }

      return {
        ...item,
        unitName: effectiveUnit,
        unit: effectiveUnit,
        unitType: effectiveUnitType,
        baseUnitName: unitName,
        brandName: item.brandName ?? brandName,
        subUnitName: item.subUnitName ?? subUnitName,
        conversionRate: cRate,
        product: {
          ...prod,
          unitName,
          baseUnitName: unitName,
          brandName,
          subUnitName,
          categoryName,
          subCategoryName,
        },
      };
    });

    return {
      ...sale,
      customerName: sale.customer?.name ?? sale.customerName ?? undefined,
      customerPhone: sale.customer?.phone ?? sale.customerPhone ?? undefined,
      customerAddress: sale.customer?.address ?? sale.customerAddress ?? undefined,
      customerGstin: sale.customer?.taxNumber ?? sale.customer?.taxId ?? sale.customer?.gstin ?? sale.customerGstin ?? undefined,
      items: formattedItems,
    };
  }

  async findAll(query?: any) {
    const where: Prisma.SaleWhereInput = { deletedAt: null };

    if (query?.customerId) {
      where.customerId = Number(query.customerId);
    }
    if (query?.status) {
      where.status = String(query.status);
    }
    if (query?.paymentStatus) {
      where.paymentStatus = String(query.paymentStatus);
    }
    if (query?.search && String(query.search).trim()) {
      const q = String(query.search).trim();
      where.OR = [
        { invoiceNumber: { contains: q } },
        { status: { contains: q } },
        { paymentStatus: { contains: q } },
        { notes: { contains: q } },
        { customer: { name: { contains: q } } },
        { customer: { phone: { contains: q } } },
      ];
    }

    const hasPagination = query?.page !== undefined || query?.limit !== undefined;
    const page = Math.max(1, Number(query?.page || 1));
    const limit = Math.max(1, Number(query?.limit || 10));
    const skip = (page - 1) * limit;

    const [total, sales] = await Promise.all([
      hasPagination ? this.prisma.sale.count({ where }) : Promise.resolve(0),
      this.prisma.sale.findMany({
        where,
        include: this.saleInclude,
        orderBy: { id: "desc" },
        ...(hasPagination ? { skip, take: limit } : {}),
      }),
    ]);

    const mapped = sales.map((sale) => this.formatSale(sale));

    if (hasPagination) {
      return {
        data: mapped,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      };
    }

    return mapped;
  }

  async findOne(id: any) {
    let saleId: bigint | null = null;
    try {
      if (typeof id === "bigint") {
        saleId = id;
      } else if (/^\d+$/.test(String(id).trim())) {
        saleId = BigInt(String(id).trim());
      }
    } catch (_) {}

    const idStr = String(id).trim();
    const item = await this.prisma.sale.findFirst({
      where: {
        deletedAt: null,
        OR: [
          ...(saleId !== null ? [{ id: saleId }] : []),
          { invoiceNumber: idStr },
        ],
      },
      include: this.saleInclude,
    });
    if (!item) {
      throw new NotFoundException("Sale not found");
    }
    return this.formatSale(item);
  }

  async update(id: any, updateSaleDto: UpdateSaleDto) {
    let saleId: bigint | null = null;
    try {
      if (typeof id === "bigint") {
        saleId = id;
      } else if (/^\d+$/.test(String(id).trim())) {
        saleId = BigInt(String(id).trim());
      }
    } catch (_) {}

    const idStr = String(id).trim();
    const invNum = updateSaleDto.invoiceNumber ? String(updateSaleDto.invoiceNumber).trim() : null;
    const existing = await this.prisma.sale.findFirst({
      where: {
        deletedAt: null,
        OR: [
          ...(saleId !== null ? [{ id: saleId }] : []),
          { invoiceNumber: idStr },
          ...(invNum ? [{ invoiceNumber: invNum }] : []),
        ],
      },
      include: {
        items: {
          include: {
            productUnit: true,
          },
        },
      },
    });
    if (!existing) {
      throw new NotFoundException("Sale not found");
    }
    const targetSaleId = existing.id;

    const { items, paymentAmount, paymentMethod, ...saleData } = updateSaleDto;

    return this.prisma.$transaction(async (tx) => {
      let resolvedWarehouseId: number | null = null;
      if (saleData.warehouseId) {
        const wh = await tx.warehouse.findUnique({ where: { id: Number(saleData.warehouseId) } });
        resolvedWarehouseId = wh ? wh.id : null;
      }
      if (!resolvedWarehouseId && existing.warehouseId) {
        resolvedWarehouseId = existing.warehouseId;
      }
      if (!resolvedWarehouseId) {
        const defaultWh = await tx.warehouse.findFirst();
        resolvedWarehouseId = defaultWh ? defaultWh.id : null;
      }
      const oldWarehouseId = existing.warehouseId || resolvedWarehouseId;

      if (items && Array.isArray(items)) {
        const resolvedItems: any[] = [];
        for (const item of items) {
          const prodId = BigInt(item.productId);
          const product = await tx.product.findUnique({
            where: { id: prodId },
            include: { productUnits: true },
          });
          if (!product) throw new NotFoundException(`Product ${item.productId} not found`);

          let targetFactor = 1;
          if ((item as any).unitType === 'base') {
            targetFactor = Number((item as any).conversionRate || 1);
          } else if ((item as any).unitType === 'sub') {
            targetFactor = 1;
          }

          let puId = item.productUnitId ? BigInt(item.productUnitId) : null;
          let pu = puId ? await tx.productUnit.findUnique({ where: { id: puId } }) : null;

          if (!pu && (item as any).unitType) {
            // Find or create product unit that matches targetFactor
            pu = product.productUnits?.find(u => Number(u.conversionFactor) === targetFactor)
              || product.productUnits?.find(u => u.unitId === (product.baseUnitId || 1))
              || (product.productUnits && product.productUnits.length > 0 ? product.productUnits[0] : null);
            if (!pu) {
              const targetUnitId = product.baseUnitId || 1;
              const existingUnit = await tx.productUnit.findFirst({
                where: { productId: product.id, unitId: targetUnitId },
              });
              if (existingUnit) {
                pu = existingUnit;
              } else {
                try {
                  pu = await tx.productUnit.create({
                    data: {
                      productId: product.id,
                      unitId: targetUnitId,
                      conversionFactor: targetFactor,
                    },
                  });
                } catch {
                  pu = await tx.productUnit.findFirst({
                    where: { productId: product.id, unitId: targetUnitId },
                  });
                }
              }
            }
            puId = pu ? pu.id : null;
          } else if (!pu) {
            if (product.defaultSalesUnitId) {
              pu = await tx.productUnit.findUnique({ where: { id: product.defaultSalesUnitId } });
            } else if (product.productUnits && product.productUnits.length > 0) {
              pu = product.productUnits[0];
            } else {
              const targetUnitId = product.baseUnitId || 1;
              const existingUnit = await tx.productUnit.findFirst({
                where: { productId: product.id, unitId: targetUnitId },
              });
              if (existingUnit) {
                pu = existingUnit;
              } else {
                try {
                  pu = await tx.productUnit.create({
                    data: {
                      productId: product.id,
                      unitId: targetUnitId,
                      conversionFactor: 1,
                    },
                  });
                } catch {
                  pu = await tx.productUnit.findFirst({
                    where: { productId: product.id, unitId: targetUnitId },
                  });
                }
              }
            }
            puId = pu ? pu.id : null;
          }

          const conversionFactor = pu ? Number(pu.conversionFactor || 1) : targetFactor;
          const baseQuantity = Number(item.quantity) * conversionFactor;

          resolvedItems.push({
            ...item,
            productId: prodId,
            productUnitId: puId,
            unitId: pu?.unitId ?? (product.baseUnitId || 1),
            baseQuantity,
            unit: (item as any).unit || (item as any).unitName || null,
            unitType: (item as any).unitType || 'base',
            conversionRate: (item as any).conversionRate ? Number((item as any).conversionRate) : null,
          });
        }

        // Status checks for stock adjustment
        const isOldStocked = isStockedStatus(existing.status);
        const isNewStocked = isStockedStatus(saleData.status || existing.status);

        // 1. Reverse stock of old items (add back what previous sale deducted)
        if (isOldStocked && oldWarehouseId && existing.items) {
          for (const oldItem of existing.items) {
            let oldConv = 1;
            if (oldItem.productUnit?.conversionFactor) {
              oldConv = Number(oldItem.productUnit.conversionFactor);
            } else if (oldItem.productUnitId) {
              const pu = await tx.productUnit.findUnique({ where: { id: oldItem.productUnitId } });
              if (pu?.conversionFactor) oldConv = Number(pu.conversionFactor);
            }
            const oldBaseQty = Number(oldItem.quantity) * oldConv;

            await applyStockDelta(tx, {
              productId: oldItem.productId,
              warehouseId: oldWarehouseId,
              delta: round4(oldBaseQty),
            });

            await tx.stockTransaction.create({
              data: {
                productId: oldItem.productId,
                warehouseId: oldWarehouseId,
                transactionType: "SALE_UPDATE_REVERSAL",
                referenceId: `SALE-${existing.id}`,
                unitId: oldItem.productUnit?.unitId ?? null,
                unitQuantity: Number(oldItem.quantity),
                baseQuantity: oldBaseQty,
              },
            });
          }
        }

        // 2. Deduct stock for new items
        if (isNewStocked && resolvedWarehouseId) {
          for (const newItem of resolvedItems) {
            await applyStockDelta(tx, {
              productId: newItem.productId,
              warehouseId: resolvedWarehouseId,
              delta: -newItem.baseQuantity,
              strict: strictStockEnabled(),
            });

            await tx.stockTransaction.create({
              data: {
                productId: newItem.productId,
                warehouseId: resolvedWarehouseId,
                transactionType: "SALE_UPDATE",
                referenceId: `SALE-${existing.id}`,
                unitId: newItem.unitId,
                unitQuantity: -Number(newItem.quantity),
                baseQuantity: -newItem.baseQuantity,
              },
            });
          }
        }

        // 3. Bump version and updatedAt for all affected products
        const affectedProductIds = new Set<bigint>();
        existing.items?.forEach((i) => affectedProductIds.add(i.productId));
        resolvedItems.forEach((i) => affectedProductIds.add(i.productId));
        for (const pId of affectedProductIds) {
          try {
            await tx.product.update({
              where: { id: pId },
              data: { version: { increment: 1 }, updatedAt: new Date() },
            });
          } catch (_) {}
        }

        // 4. Replace sale items
        await tx.saleItem.deleteMany({
          where: { saleId: targetSaleId },
        });

        await tx.saleItem.createMany({
          data: resolvedItems.map((item) => ({
            saleId: targetSaleId,
            productId: item.productId,
            productUnitId: item.productUnitId,
            quantity: Number(item.quantity),
            unitPrice: Number(item.unitPrice),
            discount: Number(item.discount || 0),
            taxAmount: Number(item.taxAmount || 0),
            total: Number(item.total),
            unit: item.unit || item.unitName || null,
            unitType: item.unitType || 'base',
            conversionRate: item.conversionRate ? Number(item.conversionRate) : null,
          })),
        });
      }

      // 4b. Status-only change (no items supplied): move stock when the document enters/leaves a stocked status
      if (!(items && Array.isArray(items)) && saleData.status !== undefined) {
        const wasStocked = isStockedStatus(existing.status);
        const willBeStocked = isStockedStatus(saleData.status);
        if (wasStocked !== willBeStocked && oldWarehouseId && existing.items) {
          for (const oldItem of existing.items) {
            const factor = oldItem.productUnit?.conversionFactor ? Number(oldItem.productUnit.conversionFactor) : 1;
            const baseQty = round4(Number(oldItem.quantity) * factor);
            await applyStockDelta(tx, {
              productId: oldItem.productId,
              warehouseId: oldWarehouseId,
              delta: willBeStocked ? -baseQty : baseQty,
              strict: willBeStocked ? strictStockEnabled() : false,
            });
            await tx.stockTransaction.create({
              data: {
                productId: oldItem.productId,
                warehouseId: oldWarehouseId,
                transactionType: willBeStocked ? "SALE_STATUS_STOCK_OUT" : "SALE_STATUS_STOCK_IN",
                referenceId: `SALE-${existing.id}`,
                unitId: oldItem.productUnit?.unitId ?? null,
                unitQuantity: willBeStocked ? -Number(oldItem.quantity) : Number(oldItem.quantity),
                baseQuantity: willBeStocked ? -baseQty : baseQty,
              },
            });
          }
        }
      }

      // 5. Update sale fields
      const updateData: any = {};
      if (saleData.subTotal !== undefined) updateData.subTotal = Number(saleData.subTotal);
      if (saleData.taxTotal !== undefined) updateData.taxTotal = Number(saleData.taxTotal);
      if (saleData.discountTotal !== undefined) updateData.discountTotal = Number(saleData.discountTotal);
      if (saleData.grandTotal !== undefined) updateData.grandTotal = Number(saleData.grandTotal);
      if (saleData.paid !== undefined) updateData.paid = Number(saleData.paid);
      if (saleData.due !== undefined) updateData.due = Number(saleData.due);
      if (saleData.status !== undefined) updateData.status = saleData.status;
      if (saleData.paymentStatus !== undefined) updateData.paymentStatus = saleData.paymentStatus;
      if (saleData.notes !== undefined) updateData.notes = saleData.notes;
      if (saleData.previousDue !== undefined) updateData.previousDue = Number(saleData.previousDue);
      if (saleData.advancePayment !== undefined) updateData.advancePayment = Number(saleData.advancePayment);
      if (saleData.showPreviousBalance !== undefined) updateData.showPreviousBalance = Boolean(saleData.showPreviousBalance);
      if (saleData.warehouseId !== undefined) updateData.warehouseId = resolvedWarehouseId;
      if (saleData.branchId !== undefined) {
        let bId: number | null = null;
        if (saleData.branchId) {
          const br = await tx.branch.findUnique({ where: { id: Number(saleData.branchId) } });
          bId = br ? br.id : null;
        }
        updateData.branchId = bId;
      }
      if (saleData.customerId !== undefined) {
        let cId: number | null = null;
        if (saleData.customerId) {
          const cust = await tx.customer.findUnique({ where: { id: Number(saleData.customerId) } });
          cId = cust ? cust.id : null;
        }
        updateData.customerId = cId;
      }
      if (saleData.saleDate !== undefined) updateData.saleDate = new Date(saleData.saleDate);

      const updated = await tx.sale.update({
        where: { id: targetSaleId },
        data: updateData,
        include: this.saleInclude,
      });

      // 6. Synchronize Payment records with updated paid amount
      const targetPaid = saleData.paid !== undefined
        ? Number(saleData.paid)
        : (paymentAmount !== undefined ? Number(paymentAmount) : undefined);

      if (targetPaid !== undefined) {
        const allSalePayments = await tx.salePayment.findMany({
          where: { saleId: targetSaleId, deletedAt: null },
          include: { payment: true },
        });

        // A payment whose reference is this invoice number is the receipt taken with the sale.
        // Any other linked payment is an older customer advance that was applied to this sale:
        // it must never be edited or deleted here (it belongs to the customer, not to the invoice).
        const isOwn = (sp: any) => !sp.payment || sp.payment.referenceNumber === existing.invoiceNumber;
        const ownSalePayments = allSalePayments.filter(isOwn);
        const advanceLinked = allSalePayments.filter((sp: any) => !isOwn(sp));
        const advanceApplied = advanceLinked.reduce((sum: number, sp: any) => sum + Number(sp.payment?.amount || 0), 0);
        const freshTarget = Math.max(0, Number((targetPaid - advanceApplied).toFixed(2)));

        const softDeleteOwn = async (sp: any) => {
          await tx.salePayment.delete({ where: { id: sp.id } });
          if (sp.paymentId) {
            await tx.payment.update({ where: { id: sp.paymentId }, data: { deletedAt: new Date() } }).catch(() => {});
          }
        };

        if (freshTarget <= 0) {
          for (const sp of ownSalePayments) await softDeleteOwn(sp);
        } else if (ownSalePayments.length > 0) {
          const primarySp = ownSalePayments[0];
          if (primarySp.paymentId) {
            await tx.payment.update({
              where: { id: primarySp.paymentId },
              data: {
                amount: freshTarget,
                paymentMethod: paymentMethod || primarySp.payment?.paymentMethod || "CASH",
                customerId: saleData.customerId !== undefined ? updateData.customerId : existing.customerId,
                updatedAt: new Date(),
              },
            });
          }
          for (let i = 1; i < ownSalePayments.length; i++) await softDeleteOwn(ownSalePayments[i]);
        } else {
          const newPayment = await tx.payment.create({
            data: {
              paymentDate: new Date(),
              amount: freshTarget,
              paymentMethod: paymentMethod || "CASH",
              referenceNumber: existing.invoiceNumber,
              type: "receive",
              customerId: saleData.customerId !== undefined ? updateData.customerId : existing.customerId,
            },
          });
          await tx.salePayment.create({
            data: { saleId: targetSaleId, paymentId: newPayment.id },
          });
        }
      }

      if (existing.customerId) {
        await recalculateCustomerBalance(tx, existing.customerId);
      }
      if (updateData.customerId && updateData.customerId !== existing.customerId) {
        await recalculateCustomerBalance(tx, updateData.customerId);
      }

      return this.formatSale(updated);
    });
  }

  async remove(id: any) {
    let saleId: bigint | null = null;
    try {
      if (typeof id === "bigint") {
        saleId = id;
      } else if (/^\d+$/.test(String(id).trim())) {
        saleId = BigInt(String(id).trim());
      }
    } catch (_) {}

    const idStr = String(id).trim();
    const existing = await this.prisma.sale.findFirst({
      where: saleId !== null
        ? { id: saleId, deletedAt: null }
        : { invoiceNumber: idStr, deletedAt: null },
      include: {
        items: {
          include: {
            productUnit: true,
          },
        },
      },
    });
    if (!existing) {
      throw new NotFoundException("Sale not found");
    }

    return this.prisma.$transaction(async (tx) => {
      // 1. Restore stock only if this sale actually deducted it (stocked status), and only for the
      //    quantity that has not already been put back by sale returns.
      let targetWarehouseId = existing.warehouseId;
      if (!targetWarehouseId) {
        const defaultWh = await tx.warehouse.findFirst({ where: { deletedAt: null } }) || (await tx.warehouse.findFirst());
        targetWarehouseId = defaultWh ? defaultWh.id : null;
      }

      const existingItems: any[] = (existing as any).items || [];
      if (isStockedStatus(existing.status) && targetWarehouseId && existingItems.length > 0) {
        // base quantity already restocked through active sale returns, per product
        const returnedByProduct = new Map<string, number>();
        if (tx.saleReturnItem?.findMany) {
          const returnedItems = await tx.saleReturnItem.findMany({
            where: { saleReturn: { saleId: existing.id, deletedAt: null }, deletedAt: null },
          });
          const puIds = Array.from(new Set(returnedItems.filter((r: any) => r.productUnitId).map((r: any) => r.productUnitId)));
          const pus = puIds.length && tx.productUnit?.findMany ? await tx.productUnit.findMany({ where: { id: { in: puIds as bigint[] } } }) : [];
          const factorById = new Map((pus as any[]).map((pu) => [pu.id.toString(), Number(pu.conversionFactor || 1)]));
          for (const r of returnedItems as any[]) {
            const f = r.productUnitId ? factorById.get(r.productUnitId.toString()) ?? 1 : 1;
            const k = r.productId.toString();
            returnedByProduct.set(k, (returnedByProduct.get(k) || 0) + Number(r.quantity) * f);
          }
        }

        for (const item of existingItems) {
          const convFactor = item.productUnit?.conversionFactor ? Number(item.productUnit.conversionFactor) : 1;
          const soldBase = Number(item.quantity) * convFactor;
          const k = item.productId.toString();
          const alreadyBack = Math.min(soldBase, returnedByProduct.get(k) || 0);
          returnedByProduct.set(k, (returnedByProduct.get(k) || 0) - alreadyBack);
          const baseQty = round4(soldBase - alreadyBack);

          if (baseQty > 0) {
            await applyStockDelta(tx, {
              productId: item.productId,
              warehouseId: targetWarehouseId,
              delta: baseQty,
            });

            // Create reversing StockTransaction
            await tx.stockTransaction.create({
              data: {
                productId: item.productId,
                warehouseId: targetWarehouseId,
                transactionType: "SALE_CANCELLED",
                referenceId: `SALE-${existing.id}`,
                unitId: item.productUnit?.unitId ?? null,
                unitQuantity: Number(item.quantity),
                baseQuantity: baseQty,
              },
            });
          }
        }
      }

      // 2. Mark items soft-deleted
      if (tx.saleItem?.updateMany) {
        await tx.saleItem.updateMany({
          where: { saleId: existing.id },
          data: { deletedAt: new Date() },
        });
      }

      // 3. Payments: soft-delete the receipt(s) taken with this sale, but RELEASE (un-link) any older
      //    customer advance that had been applied to it so the customer keeps that credit.
      if (tx.salePayment?.findMany) {
        const salePayments: any[] = await tx.salePayment.findMany({
          where: { saleId: existing.id },
          include: { payment: true },
        });
        const isOwn = (sp: any) => !sp.payment || sp.payment.referenceNumber === existing.invoiceNumber;
        const ownIds = salePayments.filter(isOwn).map((sp) => sp.paymentId);
        const advanceLinkIds = salePayments.filter((sp) => !isOwn(sp)).map((sp) => sp.id);

        if (ownIds.length > 0 && tx.payment?.updateMany) {
          await tx.payment.updateMany({
            where: { id: { in: ownIds } },
            data: { deletedAt: new Date() },
          });
        }
        if (advanceLinkIds.length > 0 && tx.salePayment?.deleteMany) {
          await tx.salePayment.deleteMany({ where: { id: { in: advanceLinkIds } } });
        }
      }
      if (existing.invoiceNumber && tx.payment?.updateMany) {
        // balance-adjustment rows created for this invoice (not linked through SalePayment)
        await tx.payment.updateMany({
          where: {
            referenceNumber: existing.invoiceNumber,
            customerId: existing.customerId ?? null,
            paymentMethod: "adjustment",
            deletedAt: null,
          },
          data: { deletedAt: new Date() },
        });
      }
      if (tx.salePayment?.updateMany) {
        await tx.salePayment.updateMany({
          where: { saleId: existing.id },
          data: { deletedAt: new Date() },
        });
      }

      // 4. Mark sale soft-deleted
      await tx.sale.update({
        where: { id: existing.id },
        data: { deletedAt: new Date() },
      });

      // 5. Update customer balance in DB
      if (existing.customerId) {
        await recalculateCustomerBalance(tx, existing.customerId);
      }

      return {
        success: true,
        message: "Sale deleted successfully",
        id: existing.id.toString(),
        invoiceNumber: existing.invoiceNumber,
      };
    });
  }
}
