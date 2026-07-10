-- AlterTable
ALTER TABLE "User" ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ALTER COLUMN "photo" DROP NOT NULL;

-- DropTable
DROP TABLE IF EXISTS "Chat";

-- CreateTable
CREATE TABLE "BoardSnapshot" (
    "roomKey" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BoardSnapshot_pkey" PRIMARY KEY ("roomKey")
);
