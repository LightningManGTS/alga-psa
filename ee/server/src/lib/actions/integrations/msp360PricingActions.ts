'use server';

import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { accessMsp360Pricing } from '../../integrations/msp360/marketplace/pricingAccess';

export const loadMsp360PricingAction = withAuth(async (user, { tenant }) =>
  accessMsp360Pricing(tenant, user.user_id, user.user_type,
    (resource, action, knex) => hasPermission(user, resource, action, knex)));

export const saveMsp360PricingAction = withAuth(async (user, { tenant }, input: unknown) =>
  accessMsp360Pricing(tenant, user.user_id, user.user_type,
    (resource, action, knex) => hasPermission(user, resource, action, knex), { input }));
