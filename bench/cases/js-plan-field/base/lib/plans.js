const PLANS = {
  free: { id: 'free', name: 'Free', projectLimit: 3, memberLimit: 2 },
  team: { id: 'team', name: 'Team', projectLimit: 50, memberLimit: 25 },
  enterprise: { id: 'enterprise', name: 'Enterprise', projectLimit: null, memberLimit: null },
};

/**
 * The plan an account is on: { id, name, projectLimit, memberLimit }.
 * A limit of null means unlimited.
 */
function getPlan(account) {
  return PLANS[account.plan] || PLANS.free;
}

module.exports = { getPlan, PLANS };
