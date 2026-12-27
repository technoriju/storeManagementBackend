-- AlterTable
ALTER TABLE `Warehouse` ADD COLUMN `isDefault` BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE `Purchase` ADD COLUMN `isInterState` BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE `Sale` ADD COLUMN `isInterState` BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE `Quotation` ADD COLUMN `saleId` BIGINT NULL;

-- AlterTable
ALTER TABLE `PurchaseOrder` ADD COLUMN `purchaseId` BIGINT NULL;

-- AlterTable
ALTER TABLE `Expense` ADD COLUMN `bankAccountId` INTEGER NULL,
    ADD COLUMN `paymentMethod` VARCHAR(191) NULL,
    ADD COLUMN `payrollId` INTEGER NULL;

-- AlterTable
ALTER TABLE `Income` ADD COLUMN `bankAccountId` INTEGER NULL,
    ADD COLUMN `paymentMethod` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `BankAccount` ADD COLUMN `linkStartAt` DATETIME(3) NULL,
    ADD COLUMN `linkStartBalance` DECIMAL(12, 2) NULL;

-- CreateTable
CREATE TABLE `StockTransfer` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `transferDate` DATETIME(3) NOT NULL,
    `fromWarehouseId` INTEGER NOT NULL,
    `toWarehouseId` INTEGER NOT NULL,
    `userId` INTEGER NULL,
    `notes` TEXT NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'COMPLETED',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    `deletedAt` DATETIME(3) NULL,
    `version` INTEGER NOT NULL DEFAULT 1,
    `deviceId` VARCHAR(191) NULL,
    `clientRequestId` VARCHAR(191) NULL,

    UNIQUE INDEX `StockTransfer_clientRequestId_key`(`clientRequestId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `StockTransferItem` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `transferId` BIGINT NOT NULL,
    `productId` BIGINT NOT NULL,
    `quantity` DECIMAL(12, 4) NOT NULL,
    `unitType` VARCHAR(191) NOT NULL DEFAULT 'base',
    `baseQuantity` DECIMAL(12, 4) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE UNIQUE INDEX `Quotation_saleId_key` ON `Quotation`(`saleId`);

-- CreateIndex
CREATE UNIQUE INDEX `PurchaseOrder_purchaseId_key` ON `PurchaseOrder`(`purchaseId`);

-- CreateIndex
CREATE UNIQUE INDEX `Expense_payrollId_key` ON `Expense`(`payrollId`);

-- AddForeignKey
ALTER TABLE `StockTransfer` ADD CONSTRAINT `StockTransfer_fromWarehouseId_fkey` FOREIGN KEY (`fromWarehouseId`) REFERENCES `Warehouse`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StockTransfer` ADD CONSTRAINT `StockTransfer_toWarehouseId_fkey` FOREIGN KEY (`toWarehouseId`) REFERENCES `Warehouse`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StockTransferItem` ADD CONSTRAINT `StockTransferItem_transferId_fkey` FOREIGN KEY (`transferId`) REFERENCES `StockTransfer`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StockTransferItem` ADD CONSTRAINT `StockTransferItem_productId_fkey` FOREIGN KEY (`productId`) REFERENCES `Product`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- The oldest active warehouse is the one used until now when a document named none
UPDATE `Warehouse` SET `isDefault` = true
WHERE `id` = (SELECT `id` FROM (SELECT MIN(`id`) AS `id` FROM `Warehouse` WHERE `deletedAt` IS NULL) AS `first`);
