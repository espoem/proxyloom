{{- define "proxyloom.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "proxyloom.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name (include "proxyloom.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "proxyloom.labels" -}}
app.kubernetes.io/name: {{ include "proxyloom.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{- end -}}

{{- define "proxyloom.selectorLabels" -}}
app.kubernetes.io/name: {{ include "proxyloom.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "proxyloom.serviceAccountName" -}}
{{- include "proxyloom.fullname" . -}}
{{- end -}}

{{/* The images run as uid 10001 (Python), uid 1000 (Node) or uid 100 (Actor); each pod sets its own user. */}}
{{- define "proxyloom.podSecurityContext" -}}
runAsNonRoot: true
runAsUser: {{ .uid }}
runAsGroup: {{ .uid }}
fsGroup: {{ .uid }}
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{- define "proxyloom.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop:
    - ALL
{{- end -}}

{{- define "proxyloom.databaseUrlEnv" -}}
- name: DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: {{ .Values.secretRefs.databaseUrl.name }}
      key: {{ .Values.secretRefs.databaseUrl.key }}
{{- end -}}

{{- define "proxyloom.ingestTokenEnv" -}}
- name: INGEST_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ .Values.secretRefs.ingestToken.name }}
      key: {{ .Values.secretRefs.ingestToken.key }}
{{- end -}}

{{/* Credentials and endpoint for the AWS SDK. The local profile points them at floci, which accepts any pair. */}}
{{- define "proxyloom.awsCredentialsEnv" -}}
- name: AWS_REGION
  value: {{ .Values.config.awsRegion | quote }}
- name: AWS_DEFAULT_REGION
  value: {{ .Values.config.awsRegion | quote }}
- name: AWS_ACCESS_KEY_ID
  valueFrom:
    secretKeyRef:
      name: {{ .Values.secretRefs.aws.name }}
      key: {{ .Values.secretRefs.aws.accessKeyIdKey }}
- name: AWS_SECRET_ACCESS_KEY
  valueFrom:
    secretKeyRef:
      name: {{ .Values.secretRefs.aws.name }}
      key: {{ .Values.secretRefs.aws.secretAccessKeyKey }}
{{- end -}}

{{- define "proxyloom.awsEnv" -}}
{{- if .Values.config.awsEndpointUrl }}
- name: AWS_ENDPOINT_URL
  value: {{ .Values.config.awsEndpointUrl | quote }}
{{- end }}
{{ include "proxyloom.awsCredentialsEnv" . }}
{{- end -}}

{{/* OTLP export only when a collector is configured; without one nothing is exported (ADR 8). */}}
{{- define "proxyloom.otelEnv" -}}
{{- if .root.Values.config.otlpEndpoint }}
- name: OTEL_EXPORTER_OTLP_ENDPOINT
  value: {{ .root.Values.config.otlpEndpoint | quote }}
- name: OTEL_SERVICE_NAME
  value: {{ .service | quote }}
{{- end }}
{{- end -}}

{{/*
Local dependencies that a pre-install hook needs (database, floci, Secrets) are themselves pre-install hooks at a
lower weight: Helm creates normal resources only after every pre-install hook has finished. They are not re-run on
upgrade, which keeps PostgreSQL and floci alive across `helm upgrade`. Helm does not delete hook resources on
uninstall; docs/runbooks/kubernetes.md removes them explicitly.
*/}}
{{- define "proxyloom.localHookAnnotations" -}}
helm.sh/hook: pre-install
helm.sh/hook-weight: "-10"
helm.sh/hook-delete-policy: before-hook-creation
{{- end -}}

{{/* A pod of this release by component (same namespace, so no namespaceSelector). */}}
{{- define "proxyloom.componentPeer" -}}
- podSelector:
    matchLabels:
      app.kubernetes.io/component: {{ . }}
{{- end -}}

{{/*
One client/server pair: egress on the client, ingress on the server, both on one port. A pair is two NetworkPolicies
so that the checker can name each direction.
*/}}
{{- define "proxyloom.pair" -}}
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-{{ .client }}-to-{{ .server }}-egress
  namespace: {{ .root.Release.Namespace }}
  labels:
    {{- include "proxyloom.labels" .root | nindent 4 }}
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/component: {{ .client }}
  policyTypes:
    - Egress
  egress:
    - to:
        {{- include "proxyloom.componentPeer" .server | nindent 8 }}
      ports:
        - protocol: TCP
          port: {{ .port }}
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-{{ .client }}-to-{{ .server }}-ingress
  namespace: {{ .root.Release.Namespace }}
  labels:
    {{- include "proxyloom.labels" .root | nindent 4 }}
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/component: {{ .server }}
  policyTypes:
    - Ingress
  ingress:
    - from:
        {{- include "proxyloom.componentPeer" .client | nindent 8 }}
      ports:
        - protocol: TCP
          port: {{ .port }}
{{- end -}}
