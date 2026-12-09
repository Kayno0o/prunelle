// Account roles: the hierarchy an app declares once, and the check `guard({ role })` and `auth.hasRole()` run against it.

/** Each role and the roles it includes: `{ super_admin: ['admin'], admin: ['user'] }` lets a super admin pass an `admin` or a `user` check, never the reverse. */
export type RoleHierarchy = Readonly<Record<string, readonly string[]>>

/** Each role of the hierarchy with every role it grants, itself included; a loop is refused, since a role cannot include itself. */
export function roleGrants(hierarchy: RoleHierarchy | undefined): ReadonlyMap<string, ReadonlySet<string>> {
  const grants = new Map<string, Set<string>>()
  if (hierarchy === undefined)
    return grants
  const visit = (role: string, path: readonly string[]): Set<string> => {
    const known = grants.get(role)
    if (known !== undefined)
      return known
    if (path.includes(role))
      throw new Error(`prunelle: the auth \`roles\` hierarchy loops through ${[...path, role].join(' > ')}: a role cannot include itself, so drop one of these links.`)
    const granted = new Set([role])
    for (const included of hierarchy[role] ?? []) {
      for (const each of visit(included, [...path, role]))
        granted.add(each)
    }
    grants.set(role, granted)
    return granted
  }
  for (const role of Object.keys(hierarchy))
    visit(role, [])
  return grants
}

/** The check `auth.hasRole` runs against a hierarchy. */
export function roleChecker(hierarchy: RoleHierarchy | undefined): (user: { roles: readonly string[] } | undefined, role: string) => boolean {
  const grants = roleGrants(hierarchy)
  return (user, role) => user !== undefined && holdsRole(grants, user.roles, role)
}

/** Whether one of `roles` is `required` or includes it; a role the hierarchy does not name grants only itself. */
export function holdsRole(grants: ReadonlyMap<string, ReadonlySet<string>>, roles: readonly string[], required: string): boolean {
  return roles.some(role => role === required || grants.get(role)?.has(required) === true)
}
