-- AlterTable
ALTER TABLE `Sale` ADD COLUMN `clientRequestId` VARCHAR(191) NULL;

-- CreateIndex
CREATE UNIQUE INDEX `Sale_clientRequestId_key` ON `Sale`(`clientRequestId`);
