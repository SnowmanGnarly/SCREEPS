// Shared hostile-creep classification (towers, safe mode, intel, remote recall).

/** Can damage creeps or structures (attack, ranged, dismantle). */
export function canFight(c: Creep): boolean {
  return c.getActiveBodyparts(ATTACK) > 0 || c.getActiveBodyparts(RANGED_ATTACK) > 0 || c.getActiveBodyparts(WORK) > 0;
}

/** Can hurt a room: fighters plus CLAIM creeps (attackController). */
export function isDangerous(c: Creep): boolean {
  return canFight(c) || c.getActiveBodyparts(CLAIM) > 0;
}

/** Can kill our creeps: ATTACK or RANGED_ATTACK. Used to decide when a remote room is unsafe. */
export function isArmed(c: Creep): boolean {
  return c.getActiveBodyparts(ATTACK) > 0 || c.getActiveBodyparts(RANGED_ATTACK) > 0;
}
