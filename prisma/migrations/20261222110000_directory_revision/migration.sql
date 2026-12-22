-- Existing directory mappings and targets belong to the same initial revision.
ALTER TABLE "TargetSystem" ADD COLUMN "directoryRevision" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ScimResource" ADD COLUMN "directoryRevision" INTEGER NOT NULL DEFAULT 0;
