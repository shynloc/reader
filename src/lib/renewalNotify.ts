import {schedulerHealth} from './schedulerMeta';

/** Compatibility exit for the retired seven-day renewal heuristic; never sends mail. */
export async function maybeSendRenewalReminder(){
  return {sent:false,reason:'legacy_renewal_retired' as const,health:schedulerHealth()};
}
