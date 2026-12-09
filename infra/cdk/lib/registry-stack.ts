import { RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

/** The images the deploy builds, one repository each (`proxyloom/ingest`, `proxyloom/normalizer`). */
export const IMAGE_NAMES = ['ingest', 'normalizer'] as const;
export type ImageName = (typeof IMAGE_NAMES)[number];
export const repositoryName = (name: ImageName) => `proxyloom/${name}`;

/**
 * The ECR repositories, in a stack of their own so the images can be pushed before the functions that run them exist.
 * Scanning on push is on, tags are immutable and the lifecycle rule keeps the last 5 images. Destroying the stack
 * empties and removes the repositories, so a teardown leaves no stored image (ECR storage is billed per GB-month).
 *
 * Lambda pulls a container image with the permissions of whoever creates or updates the function, and keeps its own
 * pull right through the repository policy below, limited to functions of this project.
 */
export class RegistryStack extends Stack {
	readonly repositories: Record<ImageName, ecr.Repository>;

	constructor(scope: Construct, id: string, props?: StackProps) {
		super(scope, id, props);
		const entries = IMAGE_NAMES.map((name) => {
			const repository = new ecr.Repository(this, `Repository-${name}`, {
				repositoryName: repositoryName(name),
				imageScanOnPush: true,
				imageTagMutability: ecr.TagMutability.IMMUTABLE,
				removalPolicy: RemovalPolicy.DESTROY,
				emptyOnDelete: true,
				lifecycleRules: [{ maxImageCount: 5 }],
			});
			repository.addToResourcePolicy(
				new iam.PolicyStatement({
					sid: 'LambdaOfThisProjectMayPull',
					principals: [new iam.ServicePrincipal('lambda.amazonaws.com')],
					actions: ['ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer'],
					conditions: {
						StringLike: {
							'aws:sourceArn': `arn:${this.partition}:lambda:${this.region}:${this.account}:function:proxyloom-*`,
						},
					},
				}),
			);
			return [name, repository] as const;
		});
		this.repositories = Object.fromEntries(entries) as Record<ImageName, ecr.Repository>;
	}
}
