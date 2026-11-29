import net from 'node:net';

export type DestinationPolicyResult = { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

const LOOPBACK_HOSTNAMES = new Set(['localhost', 'ip6-localhost', 'ip6-loopback']);

/**
 * Strips enclosing IPv6 brackets and trailing DNS dots and lowercases the host.
 * Returns the bare host suitable for `server.address`, `net.connect`, and destination checks.
 */
export function normalizeHost(rawHost: string): string {
	let host = rawHost.trim();
	if (host.startsWith('[') && host.endsWith(']')) {
		host = host.slice(1, -1);
	}
	host = host.toLowerCase();
	if (!host.includes(':')) {
		while (host.endsWith('.')) host = host.slice(0, -1);
	}
	return host;
}

/**
 * Formats an HTTP/CONNECT authority (`host:port`), re-bracketing IPv6 literals.
 */
export function formatAuthority(rawHost: string, port: number): string {
	const host = normalizeHost(rawHost);
	return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
	if (!net.isIPv4(ip)) {
		return undefined;
	}
	const parts = ip.split('.');
	if (parts.length !== 4) {
		return undefined;
	}
	const nums = parts.map((part) => Number(part));
	if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
		return undefined;
	}
	return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 0];
}

function classifyBlockedIpv4(octets: [number, number, number, number]): string | undefined {
	const [a, b] = octets;
	if (a === 127) {
		return 'Loopback IPv4 destination (127.0.0.0/8) is forbidden by destination policy';
	}
	if (a === 169 && b === 254) {
		return 'Link-local IPv4 destination (169.254.0.0/16) is forbidden by destination policy';
	}
	if (a === 0) {
		return 'Unspecified IPv4 destination (0.0.0.0/8) is forbidden by destination policy';
	}
	return undefined;
}

function parseIpv6Groups(rawIp: string): number[] | undefined {
	const zoneIndex = rawIp.indexOf('%');
	const ip = zoneIndex === -1 ? rawIp : rawIp.slice(0, zoneIndex);
	if (!net.isIPv6(ip)) {
		return undefined;
	}

	// Expand embedded dotted-quad IPv4 suffix (e.g. ::ffff:127.0.0.1) into two 16-bit hex groups.
	let normalized = ip;
	const lastColon = normalized.lastIndexOf(':');
	if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
		const ipv4 = parseIpv4Octets(normalized.slice(lastColon + 1));
		if (!ipv4) {
			return undefined;
		}
		const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
		const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
		normalized = `${normalized.slice(0, lastColon)}:${high}:${low}`;
	}

	const halves = normalized.split('::');
	if (halves.length > 2) {
		return undefined;
	}

	const left = halves[0] ? halves[0].split(':').filter((p) => p.length > 0) : [];
	const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter((p) => p.length > 0) : [];

	const missing = 8 - (left.length + right.length);
	if (halves.length === 1 && missing !== 0) {
		return undefined;
	}
	if (halves.length === 2 && missing < 1) {
		return undefined;
	}

	const allParts = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
	if (allParts.length !== 8) {
		return undefined;
	}

	const groups: number[] = [];
	for (const part of allParts) {
		const value = Number.parseInt(part, 16);
		if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
			return undefined;
		}
		groups.push(value);
	}
	return groups;
}

function classifyBlockedIpv6(groups: number[]): string | undefined {
	const isAllZero = groups.every((g) => g === 0);
	if (isAllZero) {
		return 'Unspecified IPv6 destination (::) is forbidden by destination policy';
	}

	const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
	if (isLoopback) {
		return 'Loopback IPv6 destination (::1) is forbidden by destination policy';
	}

	// fe80::/10 (fe80:: through febf:ffff:...)
	if (((groups[0] ?? 0) & 0xffc0) === 0xfe80) {
		return 'Link-local IPv6 destination (fe80::/10) is forbidden by destination policy';
	}

	// fec0::/10 (deprecated site-local)
	if (((groups[0] ?? 0) & 0xffc0) === 0xfec0) {
		return 'Site-local IPv6 destination (fec0::/10) is forbidden by destination policy';
	}

	// fc00::/7 (unique-local)
	if (((groups[0] ?? 0) & 0xfe00) === 0xfc00) {
		return 'Unique-local IPv6 destination (fc00::/7) is forbidden by destination policy';
	}

	for (const embedded of decodeEmbeddedIpv4(groups)) {
		const reason = classifyBlockedIpv4(embedded);
		if (reason) {
			return reason;
		}
	}

	return undefined;
}

function ipv4FromGroups(high: number, low: number): [number, number, number, number] {
	return [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff];
}

type Ipv4Octets = [number, number, number, number];

/**
 * Decodes the IPv4 addresses embedded in IPv6 transition forms so each can be re-checked:
 * IPv4-mapped `::ffff:0:0/96`, IPv4-compatible `::/96`, SIIT `::ffff:0:0:0/96`, NAT64 `64:ff9b::/96`,
 * 6to4 `2002::/16`, and the RFC 8215 local-use NAT64 prefix `64:ff9b:1::/48`. For the /48 prefix both the
 * last-32-bits form and the RFC 6052 section 2.2 layout (octets 1-2 after the prefix, `u` octet skipped) are decoded.
 */
function decodeEmbeddedIpv4(groups: number[]): Ipv4Octets[] {
	const g = (index: number): number => groups[index] ?? 0;
	const zero = (from: number, to: number): boolean => groups.slice(from, to).every((value) => value === 0);

	const isMapped = zero(0, 5) && g(5) === 0xffff;
	const isCompatible = zero(0, 6);
	const isSiit = zero(0, 4) && g(4) === 0xffff && g(5) === 0;
	const isNat64 = g(0) === 0x64 && g(1) === 0xff9b && zero(2, 6);
	if (isMapped || isCompatible || isSiit || isNat64) {
		return [ipv4FromGroups(g(6), g(7))];
	}
	if (g(0) === 0x64 && g(1) === 0xff9b && g(2) === 1) {
		return [ipv4FromGroups(g(6), g(7)), [(g(3) >> 8) & 0xff, g(3) & 0xff, g(4) & 0xff, (g(5) >> 8) & 0xff]];
	}
	if (g(0) === 0x2002) {
		return [ipv4FromGroups(g(1), g(2))];
	}
	return [];
}

function canonicalizePotentialIpHost(bareHost: string): string {
	// WHATWG URL canonicalizes integer/hex/octal IPv4 literals (e.g. 2130706433 -> 127.0.0.1).
	if (bareHost.includes(':')) {
		return bareHost;
	}
	try {
		return normalizeHost(new URL(`http://${bareHost}`).hostname);
	} catch {
		return bareHost;
	}
}

/**
 * Enforces the rotator's SSRF destination policy.
 * Refuses loopback, link-local (`169.254.0.0/16`, `fe80::/10`, including cloud metadata `169.254.169.254`),
 * and unspecified addresses (`0.0.0.0/8`, `::`) unless `allowPrivateTargets` is `true`.
 */
export function checkDestinationPolicy(rawHost: string, allowPrivateTargets: boolean): DestinationPolicyResult {
	if (allowPrivateTargets) {
		return { allowed: true };
	}

	const bareHost = normalizeHost(rawHost);
	if (!bareHost) {
		return { allowed: false, reason: 'Empty target host is forbidden by destination policy' };
	}

	if (LOOPBACK_HOSTNAMES.has(bareHost) || bareHost.endsWith('.localhost')) {
		return { allowed: false, reason: 'Loopback hostname destination is forbidden by destination policy' };
	}

	const canonical = canonicalizePotentialIpHost(bareHost);

	const ipv4 = parseIpv4Octets(canonical);
	if (ipv4) {
		const reason = classifyBlockedIpv4(ipv4);
		if (reason) {
			return { allowed: false, reason };
		}
		return { allowed: true };
	}

	const ipv6 = parseIpv6Groups(canonical);
	if (ipv6) {
		const reason = classifyBlockedIpv6(ipv6);
		if (reason) {
			return { allowed: false, reason };
		}
		return { allowed: true };
	}

	return { allowed: true };
}

/**
 * Applies the destination policy to every address a host name resolved to. One blocked address refuses the
 * whole name, so a mixed answer cannot slip a loopback or metadata address past the check.
 */
export function checkResolvedAddresses(
	addresses: readonly string[],
	allowPrivateTargets: boolean,
): DestinationPolicyResult {
	if (allowPrivateTargets) {
		return { allowed: true };
	}
	if (addresses.length === 0) {
		return { allowed: false, reason: 'Target host resolved to no addresses' };
	}
	for (const address of addresses) {
		const result = checkDestinationPolicy(address, false);
		if (!result.allowed) {
			return { allowed: false, reason: `Resolved address is refused: ${result.reason}` };
		}
	}
	return { allowed: true };
}
