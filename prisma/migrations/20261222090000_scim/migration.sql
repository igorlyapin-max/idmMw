CREATE TABLE "ScimAccess" (
    "targetSystemId" TEXT NOT NULL PRIMARY KEY,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "readOnly" BOOLEAN NOT NULL DEFAULT true,
    "keyHash" TEXT,
    "leaseId" TEXT,
    "leaseUntil" TIMESTAMP(3),
    CONSTRAINT "ScimAccess_targetSystemId_fkey" FOREIGN KEY ("targetSystemId")
      REFERENCES "TargetSystem"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "ScimResource" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "targetSystemId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "nativeId" TEXT NOT NULL,
    "externalId" TEXT,
    CONSTRAINT "ScimResource_targetSystemId_fkey" FOREIGN KEY ("targetSystemId")
      REFERENCES "TargetSystem"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ScimResource_targetSystemId_kind_nativeId_key"
    ON "ScimResource"("targetSystemId", "kind", "nativeId");
CREATE UNIQUE INDEX "ScimResource_targetSystemId_kind_externalId_key"
    ON "ScimResource"("targetSystemId", "kind", "externalId");
