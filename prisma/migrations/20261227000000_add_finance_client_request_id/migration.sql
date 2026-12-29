-- AlterTable
ALTER TABLE `Expense` ADD COLUMN `clientRequestId` VARCHAR(191) NULL;

-- CreateIndex
CREATE UNIQUE INDEX `Expense_clientRequestId_key` ON `Expense`(`clientRequestId`);

-- AlterTable
ALTER TABLE `Income` ADD COLUMN `clientRequestId` VARCHAR(191) NULL;

-- CreateIndex
CREATE UNIQUE INDEX `Income_clientRequestId_key` ON `Income`(`clientRequestId`);

-- AlterTable
ALTER TABLE `MoneyTransfer` ADD COLUMN `clientRequestId` VARCHAR(191) NULL;

-- CreateIndex
CREATE UNIQUE INDEX `MoneyTransfer_clientRequestId_key` ON `MoneyTransfer`(`clientRequestId`);
