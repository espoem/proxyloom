import { execFileSync } from 'node:child_process';
import { parseAllDocuments, stringify } from 'yaml';
import { checkPolicies, COLLECTOR_CIDR, type Profile } from './k8s-policy-check.ts';

const chart = new URL('../deploy/helm/proxyloom', import.meta.url).pathname;

function render(...extra: string[]): string {
	return execFileSync('helm', ['template', 'proxyloom', chart, '--namespace', 'proxyloom', ...extra], {
		encoding: 'utf8',
		stdio: 'pipe',
	});
}

const local = ['--values', `${chart}/values-local.yaml`];
const renders: Record<Profile, string> = {
	base: render('--set', 'actor.enabled=true'),
	local: render(...local),
	smoke: render(...local, '--values', `${chart}/values-smoke.yaml`),
	collector: render(
		...local,
		'--set',
		'config.otlpEndpoint=http://otel-collector.observability:4318',
		'--set',
		`networkPolicy.egress.collectorCidr=${COLLECTOR_CIDR}`,
	),
};

type Doc = {
	kind: string;
	metadata: { name: string };
	spec: {
		podSelector: { matchLabels?: Record<string, string> };
		policyTypes: string[];
		ingress?: { from?: Record<string, unknown>[]; ports?: unknown[] }[];
		egress?: { to?: Record<string, unknown>[]; ports?: unknown[] }[];
	};
};

/** Re-render the policies after a mutation of one named policy. */
function mutate(profile: Profile, name: string, change: (policy: Doc) => void): string {
	return parseAllDocuments(renders[profile])
		.map((document) => document.toJS() as Doc | null)
		.filter((doc): doc is Doc => doc !== null)
		.map((doc) => {
			if (doc.kind === 'NetworkPolicy' && doc.metadata.name === name) change(doc);
			return stringify(doc);
		})
		.join('---\n');
}

describe('the chart policy guard', () => {
	it('refuses to render with the policies off unless the profile allows it explicitly', () => {
		expect(() => render('--set', 'networkPolicy.enabled=false')).toThrow(/allowDisabled/);
		expect(render('--set', 'networkPolicy.enabled=false', '--set', 'networkPolicy.allowDisabled=true')).not.toContain(
			'kind: NetworkPolicy',
		);
	});
});

describe('the rendered NetworkPolicies', () => {
	it.each(['base', 'local', 'smoke', 'collector'] as const)(
		'admit exactly the matrix flows on the %s profile',
		(profile) => {
			expect(checkPolicies(renders[profile], profile)).toEqual([]);
		},
	);

	it('admit no collector egress unless config.otlpEndpoint is set', () => {
		expect(checkPolicies(renders.local, 'collector')).toContain(`missing: out:actor->cidr:${COLLECTOR_CIDR}:TCP/4318`);
		expect(checkPolicies(renders.collector, 'local')).toContain(
			`unexpected: out:ingest->cidr:${COLLECTOR_CIDR}:TCP/4318`,
		);
	});

	it('refuse a collector endpoint without the CIDR the services may reach it on', () => {
		expect(() => render(...local, '--set', 'config.otlpEndpoint=http://otel-collector.observability:4318')).toThrow(
			/collectorCidr is required/,
		);
	});

	it('flag the Actor to ingest path on either end', () => {
		const noIngress = mutate('local', 'allow-actor-to-ingest-ingress', (policy) => {
			policy.spec.ingress = [];
		});
		expect(checkPolicies(noIngress, 'local')).toContain('missing: in:ingest<-actor:TCP/8080');
		const noEgress = mutate('local', 'allow-actor-to-ingest-egress', (policy) => {
			policy.spec.egress = [];
		});
		expect(checkPolicies(noEgress, 'local')).toContain('missing: out:actor->ingest:TCP/8080');
	});

	it('flag a rule that lists no ports', () => {
		const open = mutate('local', 'allow-normalizer-to-postgres-egress', (policy) => {
			delete policy.spec.egress![0]!.ports;
		});
		expect(checkPolicies(open, 'local').some((problem) => problem.includes('lists no ports'))).toBe(true);
	});

	it('flag a peer that admits any pod', () => {
		const wide = mutate('local', 'allow-ingest-to-floci-ingress', (policy) => {
			policy.spec.ingress![0]!.from = [{ podSelector: {} }];
		});
		const problems = checkPolicies(wide, 'local');
		expect(problems).toContain('missing: in:floci<-ingest:TCP/4566');
		expect(problems.some((problem) => problem.startsWith('unexpected: in:floci<-unknown('))).toBe(true);
	});

	it('flag a missing DNS allow and a missing egress default-deny', () => {
		const noDns = mutate('local', 'allow-dns-egress', (policy) => {
			policy.spec.egress = [];
		});
		expect(checkPolicies(noDns, 'local')).toContain('missing: out:*->dns:UDP/53');
		const noDeny = mutate('local', 'default-deny-egress', (policy) => {
			policy.spec.policyTypes = ['Ingress'];
		});
		expect(checkPolicies(noDeny, 'local')).toContain('missing: deny:egress');
	});

	it('flag an unlisted flow', () => {
		const extra = renders.local + '---\n' + stringify(extraPolicy());
		expect(checkPolicies(extra, 'local')).toContain('unexpected: out:ingest->normalizer:TCP/9');
	});

	it('are not fooled by a comment or an annotation that names a policy', () => {
		const commented = `# name: allow-actor-to-ingest-egress\n${renders.local.replaceAll('kind: NetworkPolicy', 'kind: ConfigMap')}`;
		expect(checkPolicies(commented, 'local')).toContain('missing: out:actor->ingest:TCP/8080');
	});

	it('flag a policy outside the release namespace', () => {
		const moved = renders.local.replace(
			'name: allow-ingest-to-floci-egress\n  namespace: proxyloom',
			'name: allow-ingest-to-floci-egress\n  namespace: other',
		);
		expect(checkPolicies(moved, 'local')).toContain('unexpected: wrong-namespace:allow-ingest-to-floci-egress');
	});
});

describe('the chart guards', () => {
	it('refuse an own image that is neither :local nor pinned by digest', () => {
		expect(() => render(...local, '--set', 'images.ingest=ghcr.io/espoem/proxyloom-ingest:latest')).toThrow(
			/images\.ingest must end in :local or be pinned by digest/,
		);
	});

	it('refuse a third-party image without a digest', () => {
		expect(() => render(...local, '--set', 'images.postgres=docker.io/library/postgres:18.7-alpine')).toThrow(
			/images\.postgres must be pinned by a 64-hex digest/,
		);
	});

	it('accept an own image pinned by digest', () => {
		const digest = `ghcr.io/espoem/proxyloom-ingest@sha256:${'0'.repeat(64)}`;
		expect(render(...local, '--set', `images.ingest=${digest}`)).toContain(`image: ${digest}`);
	});
});

function extraPolicy(): Doc & { apiVersion: string; metadata: { name: string; namespace: string } } {
	return {
		apiVersion: 'networking.k8s.io/v1',
		kind: 'NetworkPolicy',
		metadata: { name: 'extra', namespace: 'proxyloom' },
		spec: {
			podSelector: { matchLabels: { 'app.kubernetes.io/component': 'ingest' } },
			policyTypes: ['Egress'],
			egress: [
				{
					to: [{ podSelector: { matchLabels: { 'app.kubernetes.io/component': 'normalizer' } } }],
					ports: [{ protocol: 'TCP', port: 9 }],
				},
			],
		},
	};
}
