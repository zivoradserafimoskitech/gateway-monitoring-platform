// What people may do in an organisation. Each role may do everything the ones
// before it may:
//
//   viewer    looks
//   operator  runs the plant: setpoints, emergency stop, alarms, maintenance
//   engineer  sets the plant up: sites, devices, register maps, limits,
//             schedules, alarm rules, firmware
//   admin     looks after the organisation: people, keys, sign-in, exports
export const ROLES = ["viewer", "operator", "engineer", "admin"] as const;
export type Role = (typeof ROLES)[number];

export function atLeast(role: Role, needed: Role): boolean {
  return ROLES.indexOf(role) >= ROLES.indexOf(needed);
}
