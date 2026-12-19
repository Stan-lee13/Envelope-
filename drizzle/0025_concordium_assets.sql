-- Concordium native asset (CCD) on both networks. Added to the code registry in Stage 6; seeded here so the
-- database registry matches `lib/assets/registry.ts` (tests/asset-registry.test.ts checks it). Additive only.

INSERT INTO "assets" ("id","category","canonical","symbol","name","chain_id","mint","token_standard","decimals","issuer","status","deposits","withdrawals","convertible","providers","risk_class","restricted_jurisdictions") VALUES
  ('native:CCD:concordium-testnet','native','ccd:4221332d34e1694168c2a0c0b3fd0f27','CCD','Concordium CCD on testnet','ccd:4221332d34e1694168c2a0c0b3fd0f27',NULL,NULL,6,NULL,'supported',false,false,false,'[]'::jsonb,'native-volatile',NULL),
  ('native:CCD:concordium-mainnet','native','ccd:9dd9ca4d19e9393877d2c44b70f89acb','CCD','Concordium CCD on mainnet','ccd:9dd9ca4d19e9393877d2c44b70f89acb',NULL,NULL,6,NULL,'supported',false,false,false,'[]'::jsonb,'native-volatile',NULL);