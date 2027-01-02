'use strict';

/**
 * Links an asset to a backup agent, beside its RMM link.
 *
 * `rmm_provider`, `rmm_device_id` and `rmm_organization_id` say which RMM manages an asset; the asset
 * page, its RMM badge and commands, and the "RMM managed" filter all read them. A computer that only
 * runs a backup agent is not RMM managed, so a backup integration records it in these columns instead,
 * with the same types. Nullable columns without a default are a catalog-only change on the distributed
 * table; the partial index leads with the distribution column, as `idx_assets_rmm_device` does.
 */

const { inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');
const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');

const ASSETS = 'assets';
const INDEX = 'idx_assets_backup_device';

exports.config = { transaction: false };

exports.up = async function up(knex) {
  await inLockBoundedTransaction(knex, (trx) => trx.raw(`
    ALTER TABLE ${ASSETS}
      ADD COLUMN IF NOT EXISTS backup_provider varchar(50),
      ADD COLUMN IF NOT EXISTS backup_device_id varchar(255),
      ADD COLUMN IF NOT EXISTS backup_organization_id varchar(255)
  `));

  await ensureConcurrentIndex(knex, INDEX, `
    CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX}
    ON ${ASSETS} (tenant, backup_provider, backup_device_id)
    WHERE backup_provider IS NOT NULL
  `);
};

exports.down = async function down(knex) {
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
  await inLockBoundedTransaction(knex, (trx) => trx.raw(`
    ALTER TABLE ${ASSETS}
      DROP COLUMN IF EXISTS backup_organization_id,
      DROP COLUMN IF EXISTS backup_device_id,
      DROP COLUMN IF EXISTS backup_provider
  `));
};
