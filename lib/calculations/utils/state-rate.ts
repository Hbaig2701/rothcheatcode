import type { Client } from '@/lib/types/client';
import { getDefaultStateTaxRate } from '@/lib/data/states';

/**
 * Resolve a blank `state_tax_rate` to the state's default flat rate before the
 * client reaches any engine.
 *
 * The client form always fills this field (tax-config.tsx sets
 * getDefaultStateTaxRate), but a blank value used to be resolved differently per engine:
 * the growth strategy fell back to the flat top rate, the baseline to the
 * progressive bracket table (CA/NY/NJ), and the QLAC / held-back helpers to 0%.
 * That made the two sides of one comparison tax the same income differently
 * (a CA client read +7.7% instead of +13.5%). Filling it once here gives every
 * engine the same rate the form would have set. A rate the advisor entered —
 * including 0 — is kept as is.
 */
export function withResolvedStateTaxRate<T extends Pick<Client, 'state' | 'state_tax_rate'>>(client: T): T {
  if (client.state_tax_rate !== undefined && client.state_tax_rate !== null) return client;
  // Same helper the form uses (tax-config.tsx), in percent — 0 for no-tax states.
  return { ...client, state_tax_rate: getDefaultStateTaxRate(client.state ?? '') };
}
