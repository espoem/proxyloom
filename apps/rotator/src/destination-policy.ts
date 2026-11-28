import net from 'node:net';

export type DestinationPolicyResult = { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

const DEFAULT_WEB_PORTS = new Set([80, 443]);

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
		host = host.replace(/\.+$/, '');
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

/**
 * Normalizes a per-host GCRA bucket key across HTTP and CONNECT traffic:
 * lowercase host without trailing dots, with `:port` appended only when `port` is non-default (not 80 or 443).
 */
export function normalizeBucketKey(rawHost: string, port: number): string {
	const host = normalizeHost(rawHost);
	if (DEFAULT_WEB_PORTS.has(port)) {
		return host;
	}
	return formatAuthority(host, port);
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

	// IPv4-mapped IPv6 (::ffff:0:0/96)
	const isIpv4Mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
	if (isIpv4Mapped) {
		const high = groups[6] ?? 0;
		const low = groups[7] ?? 0;
		return classifyBlockedIpv4([(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff]);
	}

	return undefined;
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

	if (bareHost === 'localhost' || bareHost.endsWith('.localhost')) {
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
