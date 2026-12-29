-- AlterTable
ALTER TABLE `Product` ADD COLUMN `openingCost` DECIMAL(14, 4) NULL;

-- AlterTable
ALTER TABLE `StockTransaction` ADD COLUMN `unitCost` DECIMAL(14, 4) NULL;

-- CreateTable
CREATE TABLE `YearClosing` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `year` INTEGER NOT NULL,
    `figures` LONGTEXT NOT NULL,
    `userId` INTEGER NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `YearClosing_year_idx`(`year`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
