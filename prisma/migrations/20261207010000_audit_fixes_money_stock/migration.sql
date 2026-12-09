-- Audit fixes: exact stock quantities per line, cost of goods, payment allocations,
-- idempotency keys, decimal balances, opening balances, shipping, adjustment metadata.

-- StockTransaction: who / why (STK-03)
ALTER TABLE `StockTransaction` ADD COLUMN `userId` INTEGER NULL,
    ADD COLUMN `reason` VARCHAR(191) NULL,
    ADD COLUMN `notes` VARCHAR(191) NULL;

-- Product: weighted average cost per stock unit (PUR-02)
ALTER TABLE `Product` ADD COLUMN `averageCost` DECIMAL(14, 4) NULL;

-- SaleItem: exact stock quantity moved + cost at time of sale (SAL-04, RPT-01)
ALTER TABLE `SaleItem` ADD COLUMN `baseQuantity` DECIMAL(12, 4) NULL,
    ADD COLUMN `costAmount` DECIMAL(12, 2) NULL;

-- PurchaseItem: unit actually purchased + exact stock quantity (PUR-03, SAL-04)
ALTER TABLE `PurchaseItem` ADD COLUMN `unit` VARCHAR(191) NULL,
    ADD COLUMN `unitType` VARCHAR(191) NULL,
    ADD COLUMN `conversionRate` DECIMAL(10, 4) NULL,
    ADD COLUMN `baseQuantity` DECIMAL(12, 4) NULL;

-- Return items: exact stock quantity moved
ALTER TABLE `SaleReturnItem` ADD COLUMN `baseQuantity` DECIMAL(12, 4) NULL;
ALTER TABLE `PurchaseReturnItem` ADD COLUMN `baseQuantity` DECIMAL(12, 4) NULL;

-- Payment allocations (PAY-01)
ALTER TABLE `SalePayment` ADD COLUMN `allocatedAmount` DECIMAL(12, 2) NULL;
ALTER TABLE `PurchasePayment` ADD COLUMN `allocatedAmount` DECIMAL(12, 2) NULL;

-- Payment: bank account link (PAY-07) + idempotency (MOB-06)
ALTER TABLE `Payment` ADD COLUMN `bankAccountId` INTEGER NULL,
    ADD COLUMN `clientRequestId` VARCHAR(191) NULL;
CREATE UNIQUE INDEX `Payment_clientRequestId_key` ON `Payment`(`clientRequestId`);

-- Customer / Supplier: decimal balances + opening balance (PAY-04)
ALTER TABLE `Customer` MODIFY `outstandingBalance` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `openingBalance` DECIMAL(12, 2) NOT NULL DEFAULT 0;
ALTER TABLE `Supplier` MODIFY `outstandingBalance` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `openingBalance` DECIMAL(12, 2) NOT NULL DEFAULT 0;

-- Returns: idempotency (MOB-06)
ALTER TABLE `SaleReturn` ADD COLUMN `clientRequestId` VARCHAR(191) NULL;
CREATE UNIQUE INDEX `SaleReturn_clientRequestId_key` ON `SaleReturn`(`clientRequestId`);
ALTER TABLE `PurchaseReturn` ADD COLUMN `clientRequestId` VARCHAR(191) NULL;
CREATE UNIQUE INDEX `PurchaseReturn_clientRequestId_key` ON `PurchaseReturn`(`clientRequestId`);

-- Sale: shipping charge (SAL-06)
ALTER TABLE `Sale` ADD COLUMN `shipping` DECIMAL(12, 2) NOT NULL DEFAULT 0;
ALTER TABLE `Purchase` ADD COLUMN `shipping` DECIMAL(12, 2) NOT NULL DEFAULT 0;
