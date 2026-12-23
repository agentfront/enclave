/**
 * OpenAPI Tool Loader
 *
 * Converts OpenAPI specifications into Enclave ToolDefinitions.
 * Uses mcp-from-openapi as an optional peer dependency.
 *
 * @packageDocumentation
 */

import { z } from 'zod';
import { sha256Hex } from './hash-utils';
import { credentialsOf, longestWriting, redactCredentials } from './credential-redaction';
import { fetchOriginBound, parseJson, readBodyStart, readBodyText, sameOrigin } from './http-utils';
import { timerDelay } from '../limits';
import type { ToolDefinition, ToolContext } from '../tool-registry';

/**
 * Largest upstream response body a tool call reads when the options name no limit.
 */
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

/**
 * Largest specification that is read when the options name no limit.
 */
export const DEFAULT_MAX_SPEC_BYTES = 32 * 1024 * 1024;

/**
 * How long fetching a specification may take, body included, when the options name no limit.
 */
const DEFAULT_SPEC_TIMEOUT_MS = 30000;

/**
 * How much of the body of an upstream error is put into the error of the tool call, in chars.
 */
const MAX_ERROR_BODY_LENGTH = 4096;

/**
 * How long the part of an error body that follows it is waited for, in ms.
 */
const ERROR_BODY_AHEAD_MS = 250;

/**
 * How much of the status text of an upstream error is put into the error of the tool call.
 */
const MAX_STATUS_TEXT_LENGTH = 128;

/**
 * Options for the OpenAPI tool loader.
 */
export interface LoaderOptions {
  /** Base URL for the upstream API */
  baseUrl?: string;
  /** Additional headers for API requests */
  headers?: Record<string, string>;
  /** Custom naming strategy for tool names */
  namingStrategy?: (method: string, path: string, operationId?: string) => string;
  /** Only include these operation IDs */
  includeOperations?: string[];
  /** Exclude these operation IDs */
  excludeOperations?: string[];
  /** Default timeout per API call in ms @default 30000 */
  perToolDeadlineMs?: number;
  /** Source/service name prefix for default tool names (prevents collisions across sources) */
  sourceName?: string;
  /** Largest upstream response body a tool call reads, in bytes @default 10485760 (10MB) */
  maxResponseBytes?: number;
  /** Headers for the request that fetches the specification (`fromURL`) */
  specHeaders?: Record<string, string>;
  /** Timeout of the request that fetches the specification, body included, in ms @default 30000 */
  specTimeoutMs?: number;
  /** Largest specification that is read, in bytes @default 33554432 (32MB) */
  maxSpecBytes?: number;
}

/**
 * Authentication configuration for upstream API requests.
 */
export interface UpstreamAuth {
  type: 'bearer' | 'api-key' | 'basic';
  token?: string;
  header?: string;
}

/**
 * Represents a parsed OpenAPI operation.
 */
interface ParsedOperation {
  operationId: string;
  method: string;
  path: string;
  summary?: string;
  description?: string;
  parameters?: Array<{
    name: string;
    in: 'path' | 'query' | 'header';
    required?: boolean;
    schema?: Record<string, unknown>;
  }>;
  requestBody?: {
    required?: boolean;
    content?: Record<string, { schema?: Record<string, unknown> }>;
  };
  deprecated?: boolean;
}

/**
 * Converts OpenAPI specs into Enclave ToolDefinitions.
 */
export class OpenApiToolLoader {
  private tools: ToolDefinition[] = [];
  private toolNames: Set<string> = new Set();
  private specHash: string;
  private readonly options: LoaderOptions;
  private readonly auth?: UpstreamAuth;

  private constructor(spec: Record<string, unknown>, hash: string, options: LoaderOptions = {}, auth?: UpstreamAuth) {
    this.options = options;
    this.auth = auth;
    this.specHash = hash;
    this.loadFromSpec(spec);
  }

  /**
   * Create a loader from a URL.
   *
   * `auth` and `options.headers` belong to the upstream API. They go with the request for the
   * specification only when the specification is on the origin of `options.baseUrl`, or when
   * no base URL is given: the specification then decides where the tools send their requests,
   * so its host is trusted with the credential either way. What the specification host itself
   * needs goes into `options.specHeaders`.
   */
  static async fromURL(url: string, options?: LoaderOptions, auth?: UpstreamAuth): Promise<OpenApiToolLoader> {
    const headers: Record<string, string> = {};
    if (!options?.baseUrl || sameOrigin(url, options.baseUrl)) {
      for (const [name, value] of Object.entries(options?.headers ?? {})) {
        setHeader(headers, name, value);
      }
      OpenApiToolLoader.applyAuth(headers, auth);
    }
    for (const [name, value] of Object.entries(options?.specHeaders ?? {})) {
      setHeader(headers, name, value);
    }

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      timerDelay(positive(options?.specTimeoutMs) ?? DEFAULT_SPEC_TIMEOUT_MS),
    );
    let parsed: unknown;
    try {
      const response = await fetchOriginBound(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
        credentials: () => credentialsOf(headers),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`Failed to fetch OpenAPI spec from ${url}: ${response.status}`);
      }
      const text = await readBodyText(response, positive(options?.maxSpecBytes) ?? DEFAULT_MAX_SPEC_BYTES);
      parsed = parseJson(text, `The OpenAPI spec from ${url} is not valid JSON`);
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(`Timed out fetching OpenAPI spec from ${url}`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`The OpenAPI spec from ${url} is not a JSON object`);
    }
    const spec = parsed as Record<string, unknown>;
    const hash = await sha256Hex(JSON.stringify(spec));

    // Resolve baseUrl: explicit option > spec.servers[0].url > fetch origin
    let resolvedBaseUrl = options?.baseUrl;
    if (!resolvedBaseUrl) {
      const servers = spec['servers'] as Array<{ url?: string }> | undefined;
      if (servers?.[0]?.url) {
        try {
          resolvedBaseUrl = new URL(servers[0].url, url).origin + new URL(servers[0].url, url).pathname;
        } catch {
          resolvedBaseUrl = new URL(url).origin;
        }
      } else {
        resolvedBaseUrl = new URL(url).origin;
      }
    }

    return new OpenApiToolLoader(spec, hash, { ...options, baseUrl: resolvedBaseUrl }, auth);
  }

  /**
   * Create a loader from a spec object.
   */
  static async fromSpec(
    spec: Record<string, unknown>,
    options?: LoaderOptions,
    auth?: UpstreamAuth,
  ): Promise<OpenApiToolLoader> {
    const hash = await sha256Hex(JSON.stringify(spec));

    // Resolve baseUrl from spec.servers when not explicitly provided
    let resolvedBaseUrl = options?.baseUrl;
    if (!resolvedBaseUrl) {
      const servers = spec['servers'] as Array<{ url?: string }> | undefined;
      if (servers?.[0]?.url) {
        try {
          const serverUrl = new URL(servers[0].url);
          resolvedBaseUrl = serverUrl.origin + serverUrl.pathname;
        } catch {
          throw new Error(
            `Cannot resolve relative server URL "${servers[0].url}" without a source URL. Use fromURL() or provide an explicit baseUrl option.`,
          );
        }
      }
    }

    return new OpenApiToolLoader(
      spec,
      hash,
      resolvedBaseUrl ? { ...options, baseUrl: resolvedBaseUrl } : options,
      auth,
    );
  }

  /**
   * Put the upstream credential into a set of request headers.
   */
  private static applyAuth(headers: Record<string, string>, auth?: UpstreamAuth): void {
    if (!auth?.token) return;
    switch (auth.type) {
      case 'bearer':
        setHeader(headers, 'Authorization', `Bearer ${auth.token}`);
        break;
      case 'api-key':
        setHeader(headers, auth.header ?? 'X-API-Key', auth.token);
        break;
      case 'basic':
        setHeader(headers, 'Authorization', `Basic ${auth.token}`);
        break;
    }
  }

  /**
   * Get all loaded tool definitions.
   */
  getTools(): ToolDefinition[] {
    return [...this.tools];
  }

  /**
   * Get all tool names.
   */
  getToolNames(): Set<string> {
    return new Set(this.toolNames);
  }

  /**
   * Get the hash of the loaded spec.
   */
  getSpecHash(): string {
    return this.specHash;
  }

  /**
   * Parse the OpenAPI spec and generate tool definitions.
   */
  private loadFromSpec(spec: Record<string, unknown>): void {
    const paths = spec['paths'] as Record<string, Record<string, unknown>> | undefined;
    if (!paths) return;

    const baseUrl = this.options.baseUrl ?? '';
    const operations = this.extractOperations(paths);

    for (const op of operations) {
      // Apply filters
      if (this.options.includeOperations && !this.options.includeOperations.includes(op.operationId)) {
        continue;
      }
      if (this.options.excludeOperations && this.options.excludeOperations.includes(op.operationId)) {
        continue;
      }

      const baseName = op.operationId || `${op.method}_${op.path.replace(/[^a-zA-Z0-9]/g, '_')}`;
      const toolName = this.options.namingStrategy
        ? this.options.namingStrategy(op.method, op.path, op.operationId)
        : this.options.sourceName
          ? `${this.options.sourceName}_${baseName}`
          : baseName;

      const { schema: argsSchema, bodyMediaType } = this.buildArgsSchema(op);
      const timeout = this.options.perToolDeadlineMs ?? 30000;

      const tool: ToolDefinition = {
        name: toolName,
        description: op.summary || op.description || `${op.method.toUpperCase()} ${op.path}`,
        argsSchema,
        config: {
          timeout,
        },
        handler: this.createHandler(op, baseUrl, bodyMediaType),
      };

      if (this.toolNames.has(toolName)) {
        throw new Error(
          `Duplicate tool name "${toolName}" generated for ${op.method.toUpperCase()} ${op.path}` +
            ` (operationId: ${op.operationId}). Use a custom namingStrategy or sourceName to disambiguate.`,
        );
      }

      this.tools.push(tool);
      this.toolNames.add(toolName);
    }
  }

  /**
   * Extract operations from OpenAPI paths.
   */
  private extractOperations(paths: Record<string, Record<string, unknown>>): ParsedOperation[] {
    const operations: ParsedOperation[] = [];
    const httpMethods = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options'];

    for (const [path, pathItem] of Object.entries(paths)) {
      const pathParams = (pathItem['parameters'] as ParsedOperation['parameters']) ?? [];

      for (const method of httpMethods) {
        const operation = pathItem[method] as Record<string, unknown> | undefined;
        if (!operation) continue;

        const operationId = (operation['operationId'] as string) || `${method}_${path.replace(/[^a-zA-Z0-9]/g, '_')}`;

        // Merge path-level and operation-level parameters; operation-level overrides by (name, in)
        const opParams = (operation['parameters'] as ParsedOperation['parameters']) ?? [];
        const merged = this.mergeParameters(pathParams, opParams);

        operations.push({
          operationId,
          method,
          path,
          summary: operation['summary'] as string | undefined,
          description: operation['description'] as string | undefined,
          parameters: merged.length > 0 ? merged : undefined,
          requestBody: operation['requestBody'] as ParsedOperation['requestBody'],
          deprecated: operation['deprecated'] as boolean | undefined,
        });
      }
    }

    return operations;
  }

  /**
   * Merge path-level and operation-level parameters, de-duplicating by (name, in).
   * Operation-level entries override path-level ones.
   */
  private mergeParameters(
    pathParams: NonNullable<ParsedOperation['parameters']>,
    opParams: NonNullable<ParsedOperation['parameters']>,
  ): NonNullable<ParsedOperation['parameters']> {
    const seen = new Map<string, (typeof opParams)[0]>();
    for (const p of pathParams) {
      seen.set(`${p.in}:${p.name}`, p);
    }
    for (const p of opParams) {
      seen.set(`${p.in}:${p.name}`, p);
    }
    return [...seen.values()];
  }

  /**
   * Build a Zod args schema from an OpenAPI operation.
   */
  private buildArgsSchema(op: ParsedOperation): { schema: z.ZodType; bodyMediaType?: string } {
    const shape: Record<string, z.ZodType> = {};
    let bodyMediaType: string | undefined;

    // Add parameters with OpenAPI type mapping
    if (op.parameters) {
      for (const param of op.parameters) {
        const baseType = this.mapOpenApiType(param.schema);
        shape[param.name] = param.required ? baseType : baseType.optional();
      }
    }

    // Add request body as 'body' parameter, inspecting content media type
    if (op.requestBody?.content) {
      const { schema: bodySchema, mediaType } = this.buildBodySchema(op.requestBody.content);
      shape['body'] = op.requestBody.required ? bodySchema : bodySchema.optional();
      bodyMediaType = mediaType;
    } else if (op.requestBody) {
      const fallback = z.record(z.string(), z.unknown());
      shape['body'] = op.requestBody.required ? fallback : fallback.optional();
    }

    const schema = Object.keys(shape).length > 0 ? z.object(shape) : z.record(z.string(), z.unknown());
    return { schema, bodyMediaType };
  }

  /**
   * Serialize a parameter value for use in URLs/headers.
   * Arrays and objects are JSON-stringified; primitives use String().
   */
  private static serializeParam(value: unknown): string {
    if (value === null || value === undefined) return '';
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
  }

  /**
   * Map an OpenAPI schema type to the corresponding Zod type.
   */
  private mapOpenApiType(schema?: Record<string, unknown>): z.ZodType {
    if (!schema || !schema['type']) return z.unknown();

    const type = schema['type'] as string;
    const enumValues = schema['enum'] as string[] | undefined;

    switch (type) {
      case 'integer':
        return z.number().int();
      case 'number':
        return z.number();
      case 'boolean':
        return z.boolean();
      case 'array':
        return z.array(this.mapOpenApiType(schema['items'] as Record<string, unknown> | undefined));
      case 'object':
        return z.record(z.string(), z.unknown());
      case 'string':
        if (enumValues && enumValues.length > 0) {
          return z.enum(enumValues as [string, ...string[]]);
        }
        return z.string();
      default:
        return z.unknown();
    }
  }

  /**
   * Build a Zod schema for the request body based on the media type.
   * Returns both the schema and the chosen media type for correct serialization.
   */
  private buildBodySchema(content: Record<string, { schema?: Record<string, unknown> }>): {
    schema: z.ZodType;
    mediaType: string;
  } {
    // Prefer JSON media types
    const jsonKey = Object.keys(content).find((k) => k.includes('json'));
    if (jsonKey) {
      const schema = content[jsonKey].schema;
      if (schema) return { schema: this.mapOpenApiType(schema), mediaType: jsonKey };
      return { schema: z.record(z.string(), z.unknown()), mediaType: jsonKey };
    }

    // Form data
    if (content['application/x-www-form-urlencoded']) {
      return { schema: z.record(z.string(), z.unknown()), mediaType: 'application/x-www-form-urlencoded' };
    }
    if (content['multipart/form-data']) {
      return { schema: z.record(z.string(), z.unknown()), mediaType: 'multipart/form-data' };
    }

    // Plain text
    const textKey = Object.keys(content).find((k) => k.startsWith('text/'));
    if (textKey) {
      return { schema: z.string(), mediaType: textKey };
    }

    // Fallback
    return { schema: z.record(z.string(), z.unknown()), mediaType: 'application/json' };
  }

  /**
   * Create a handler function for an OpenAPI operation.
   */
  private createHandler(op: ParsedOperation, baseUrl: string, bodyMediaType?: string): ToolDefinition['handler'] {
    const auth = this.auth;
    const headers = this.options.headers ?? {};

    const maxResponseBytes = positive(this.options.maxResponseBytes) ?? DEFAULT_MAX_RESPONSE_BYTES;
    const pathParams = (op.parameters ?? []).filter((param) => param.in === 'path');

    return async (args: unknown, context: ToolContext): Promise<unknown> => {
      const params = args as Record<string, unknown>;

      // Build the path. A path parameter fills its own place in the template and nothing
      // else: its value is percent-encoded, and a segment that a parameter fills must stay a
      // segment of its own (not empty, not a dot segment).
      const template = op.path.startsWith('/') ? op.path : '/' + op.path;
      const path = template
        .split('/')
        .map((segment) => {
          if (!segment.includes('{')) return segment;
          let filled = segment;
          for (const param of pathParams) {
            const value = params[param.name];
            if (value === undefined) continue;
            filled = filled.split(`{${param.name}}`).join(encodeURIComponent(OpenApiToolLoader.serializeParam(value)));
          }
          const plain = filled.replace(/%2e/gi, '.');
          if (plain === '' || plain === '.' || plain === '..') {
            throw invalidPathParameter(op);
          }
          return filled;
        })
        .join('/');

      let normalizedBase = baseUrl;
      while (normalizedBase.endsWith('/')) normalizedBase = normalizedBase.slice(0, -1);
      let url = `${normalizedBase}${path}`;

      // The URL that is requested has the path that was built: same number of segments
      let basePath: string;
      let requestPath: string;
      try {
        basePath = new URL(normalizedBase).pathname.replace(/\/+$/, '');
        requestPath = new URL(url).pathname;
      } catch {
        throw new Error(`Invalid request URL for ${op.method.toUpperCase()} ${op.path}`);
      }
      const expectedPath = basePath + (path.split(/[?#]/)[0] as string);
      if (requestPath.split('/').length !== expectedPath.split('/').length) {
        throw invalidPathParameter(op);
      }

      const queryParams: Record<string, string> = {};
      if (op.parameters) {
        for (const param of op.parameters) {
          const value = params[param.name];
          if (value === undefined) continue;

          if (param.in === 'query') {
            queryParams[param.name] = OpenApiToolLoader.serializeParam(value);
          }
        }
      }

      // Append query parameters
      const queryString = new URLSearchParams(queryParams).toString();
      if (queryString) {
        url += `?${queryString}`;
      }

      // Build request headers (only set Content-Type for methods with a body)
      const hasBody =
        (['post', 'put', 'patch', 'delete'].includes(op.method) || op.requestBody != null) &&
        Object.prototype.hasOwnProperty.call(params, 'body') &&
        params['body'] != null;
      const resolvedMediaType = bodyMediaType ?? 'application/json';
      const isMultipart = resolvedMediaType === 'multipart/form-data';
      const requestHeaders: Record<string, string> = {};
      // Omit Content-Type for multipart/form-data to let the runtime set the boundary
      if (hasBody && !isMultipart) {
        requestHeaders['Content-Type'] = resolvedMediaType;
      }

      // Header parameters come from the caller of the tool. They are set first: the headers
      // the embedder configured and the credential are set after them and replace a header
      // of the same name, whatever its case.
      if (op.parameters) {
        for (const param of op.parameters) {
          if (param.in === 'header' && params[param.name] !== undefined) {
            setHeader(requestHeaders, param.name, OpenApiToolLoader.serializeParam(params[param.name]));
          }
        }
      }
      const authHeaders: Record<string, string> = {};
      OpenApiToolLoader.applyAuth(authHeaders, auth);
      for (const [name, value] of [...Object.entries(headers), ...Object.entries(authHeaders)]) {
        setHeader(requestHeaders, name, value);
      }
      const credentials = (): string[] => credentialsOf(headers, authHeaders);

      // Build the request body
      let body: BodyInit | undefined;
      if (hasBody) {
        if (isJsonContentType(resolvedMediaType)) {
          body = JSON.stringify(params['body']);
        } else if (resolvedMediaType === 'application/x-www-form-urlencoded') {
          body = new URLSearchParams(params['body'] as Record<string, string>).toString();
        } else if (resolvedMediaType === 'multipart/form-data') {
          const formData = new FormData();
          const bodyObj = params['body'] as Record<string, unknown>;
          for (const [key, value] of Object.entries(bodyObj)) {
            formData.append(key, value instanceof Blob ? value : String(value));
          }
          body = formData;
        } else if (resolvedMediaType.startsWith('text/')) {
          body = String(params['body']);
        } else {
          body = JSON.stringify(params['body']);
        }
      }

      // The credential and the configured headers stay on the upstream's origin: a redirect
      // to another origin is followed without them.
      const response = await fetchOriginBound(url, {
        method: op.method.toUpperCase(),
        headers: requestHeaders,
        body,
        signal: context.signal,
        credentials,
      });

      if (!response.ok) throw await upstreamError(response, credentials());

      const contentType = response.headers.get('content-type') ?? '';
      const text = await readBodyText(response, maxResponseBytes);

      if (isJsonContentType(contentType)) {
        return parseJson(text, `HTTP ${response.status}: the answer is not valid JSON`);
      }
      return text;
    };
  }
}

/**
 * Whether a content type is a JSON media type: `application/json`, or one with the suffix `+json` (RFC 6838).
 */
function isJsonContentType(contentType: string): boolean {
  return contentType.includes('application/json') || contentType.includes('+json');
}

/**
 * The error of a tool call the upstream answered with an error: the status, and the start of the
 * body, both without the configured header values.
 */
async function upstreamError(response: Response, credentials: string[]): Promise<Error> {
  // A value at the end of the part that is shown is recognised by the text after it
  const { text, complete } = await readBodyStart(
    response,
    MAX_ERROR_BODY_LENGTH,
    longestWriting(credentials),
    ERROR_BODY_AHEAD_MS,
  );
  const isJson = isJsonContentType(response.headers.get('content-type') ?? '');
  const compact = complete && isJson ? compactJson(redactCredentials(text, credentials)) : undefined;
  const body = redactCredentials(compact ?? text, credentials, { limit: MAX_ERROR_BODY_LENGTH, complete });
  const statusText = redactCredentials(response.statusText, credentials, { limit: MAX_STATUS_TEXT_LENGTH });
  return new Error(`HTTP ${response.status} ${statusText}: ${body}`);
}

/**
 * A JSON text without its white space, or undefined when it is not JSON.
 */
function compactJson(text: string): string | undefined {
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/**
 * A number above zero, or undefined.
 */
function positive(value: unknown): number | undefined {
  return typeof value === 'number' && value > 0 ? value : undefined;
}

/**
 * Set a request header, replacing a header of the same name whatever its case.
 */
function setHeader(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const existing of Object.keys(headers)) {
    if (existing.toLowerCase() === lower) delete headers[existing];
  }
  headers[name] = value;
}

/**
 * The error of a tool call whose path parameters do not fill their own segments.
 */
function invalidPathParameter(op: ParsedOperation): Error {
  const error = new Error(`Invalid path parameter for ${op.method.toUpperCase()} ${op.path}`);
  (error as Error & { code?: string }).code = 'INVALID_PATH_PARAMETER';
  return error;
}
