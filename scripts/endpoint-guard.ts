/**
 * The bootstrap creates users with known passwords and TOTP secrets, so it refuses any endpoint but a local
 * floci unless the operator opts in. The pattern allows no userinfo or path (the host is exactly localhost or
 * 127.0.0.1), the same one scripts/floci-probe.sh uses.
 */
const LOCAL_ENDPOINT = /^http:\/\/(localhost|127\.0\.0\.1):[0-9]+\/?$/;

export function assertLocalEndpoint(endpoint: string, allowRemote: boolean, remoteHint?: string): void {
	if (allowRemote || LOCAL_ENDPOINT.test(endpoint)) return;
	throw new Error(
		`AWS_ENDPOINT_URL must point at a local floci (http://localhost:4566), got '${endpoint}'. ` +
			(remoteHint ?? 'Set ALLOW_REMOTE_COGNITO=1 only for a deliberate deploy.'),
	);
}
