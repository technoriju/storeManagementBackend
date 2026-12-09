-- AlterTable
ALTER TABLE `StockTransaction` ADD COLUMN `clientRequestId` VARCHAR(191) NULL;

-- CreateIndex
CREATE UNIQUE INDEX `StockTransaction_clientRequestId_key` ON `StockTransaction`(`clientRequestId`);
