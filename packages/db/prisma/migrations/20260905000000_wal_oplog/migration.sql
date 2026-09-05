-- AlterTable
ALTER TABLE "BoardSnapshot" ADD COLUMN "versionSeq" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "BoardOp" (
    "id" BIGSERIAL NOT NULL,
    "roomKey" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "shapeId" TEXT NOT NULL,
    "field" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "lamportCounter" INTEGER NOT NULL,
    "siteId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BoardOp_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BoardOp_roomKey_seq_idx" ON "BoardOp"("roomKey", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "BoardOp_roomKey_seq_key" ON "BoardOp"("roomKey", "seq");
