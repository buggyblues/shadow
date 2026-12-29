/** Share the transport instance and preserve the receiver for method overrides. */
export function installClientMethods(
  client: { prototype: object },
  groups: readonly { prototype: object }[],
) {
  for (const group of groups) {
    for (const [name, descriptor] of Object.entries(
      Object.getOwnPropertyDescriptors(group.prototype),
    )) {
      if (name === 'constructor') continue
      if (name in client.prototype) throw new Error('Duplicate SDK method ' + name)
      Object.defineProperty(client.prototype, name, descriptor)
    }
  }
}
