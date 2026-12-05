import net from 'node:net'

/**
 * Addresses that outbound requests from the server or the CLI must never reach unless an operator allows them by name:
 * loopback, private ranges, link local (which includes the cloud metadata address), shared address space, multicast,
 * reserved, documentation and benchmark ranges, and IPv6 equivalents including IPv4 mapped forms. Names that are only
 * meaningful inside a network (localhost, .local, .internal) are treated the same way.
 */
export function isPrivateAddress(host: string): boolean {
  let bare = host.replace(/^\[|\]$/g, '')
  const version = net.isIP(bare)
  if (version === 0) return /^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.lan|.*\.home\.arpa)$/i.test(bare)
  if (version === 4) {
    const [a, b, c] = bare.split('.').map(Number)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    )
  }
  // The address parser writes every IPv6 spelling the same way (0:0:0:0:0:0:0:1 becomes ::1).
  bare = new URL(`http://[${bare}]`).hostname.slice(1, -1).toLowerCase()
  return (
    bare === '::' ||
    bare === '::1' ||
    bare.startsWith('fc') ||
    bare.startsWith('fd') ||
    /^fe[89ab]/.test(bare) ||
    bare.startsWith('ff') ||
    bare.startsWith('::ffff:') ||
    bare.startsWith('64:ff9b:') ||
    bare.startsWith('2001:db8:')
  )
}
