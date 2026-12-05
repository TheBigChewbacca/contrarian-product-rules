-- Quantity limits: purchase ledger (lifetime counts) and reset log.
CREATE TABLE "PurchaseLedger" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "customerKey" TEXT NOT NULL,
    "email" TEXT,
    "orderedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PurchaseLedger_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LimitReset" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "customerKey" TEXT,
    "resetAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LimitReset_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PurchaseLedger_orderId_productId_key" ON "PurchaseLedger"("orderId", "productId");
CREATE INDEX "PurchaseLedger_shop_productId_customerKey_idx" ON "PurchaseLedger"("shop", "productId", "customerKey");
CREATE INDEX "LimitReset_shop_productId_idx" ON "LimitReset"("shop", "productId");
