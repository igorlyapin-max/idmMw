ALTER TABLE "ScimAccess" ADD COLUMN "scope" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "allowed" TEXT NOT NULL DEFAULT '[]',
  ADD COLUMN "pending" TEXT,
  ADD COLUMN "fakeState" TEXT,
  ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "ScimAccess" DROP CONSTRAINT "ScimAccess_pkey",
  ADD PRIMARY KEY ("targetSystemId", "scope");

-- No newly installed write permissions on upgrade.
UPDATE "ScimAccess" SET "readOnly" = true;
