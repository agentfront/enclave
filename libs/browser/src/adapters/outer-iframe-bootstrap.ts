/**
 * Outer Iframe Bootstrap Generator
 *
 * Generates the HTML/JS content for the outer iframe which acts as the
 * security barrier between the host page and the inner iframe where
 * user code runs.
 *
 * The outer iframe:
 * - Creates and manages the inner iframe
 * - Validates tool calls (rate limiting, pattern detection, name whitelisting)
 * - Relays validated messages between inner iframe and host page
 * - Handles console relay
 * - Enforces timeouts
 *
 * This is the browser equivalent of parent-vm-bootstrap.ts from @enclave-vm/core.
 *
 * @packageDocumentation
 */

import { buildIframeDocument, safeJsonStringify } from './iframe-html-builder';
import { generateInnerIframeDocument } from './inner-iframe-bootstrap';
import { MAX_TOOL_NAME_LENGTH } from './iframe-protocol';
import { MAX_TIMER_DELAY_MS, numberLiteral } from '../utils/numeric-option';
import type { SerializedIframeConfig, SerializableSuspiciousPattern } from '../types';

export interface OuterIframeBootstrapOptions {
  userCode: string;
  config: SerializedIframeConfig;
  requestId: string;
  suspiciousPatterns: SerializableSuspiciousPattern[];
  validationConfig: {
    validateOperationNames: boolean;
    allowedOperationPatternSource?: string;
    allowedOperationPatternFlags?: string;
    blockedOperationPatternSources?: string[];
    blockedOperationPatternFlags?: string[];
    maxOperationsPerSecond: number;
    blockSuspiciousSequences: boolean;
    rapidEnumerationThreshold: number;
    rapidEnumerationOverrides: Record<string, number>;
  };
}

/**
 * Generate the outer iframe HTML content
 */
export function generateOuterIframeHtml(options: OuterIframeBootstrapOptions): string {
  // The inner document first: the outer document carries it as text, and names its script in
  // its own policy, which the inner document inherits.
  const inner = generateInnerIframeDocument({
    userCode: options.userCode,
    config: options.config,
    requestId: options.requestId,
  });
  const script = generateOuterIframeScript(options, inner.html);
  return buildIframeDocument(script, { title: 'Enclave Outer Sandbox', childScriptHashes: [inner.scriptHash] }).html;
}

function generateOuterIframeScript(options: OuterIframeBootstrapOptions, innerHtml: string): string {
  const { config, requestId, suspiciousPatterns, validationConfig } = options;

  const patternDetectorsCode = generatePatternDetectors(suspiciousPatterns);

  return `
"use strict";
(function() {
  var requestId = ${safeJsonStringify(requestId)};
  var aborted = false;
  var completed = false;

  // ============================================================
  // Safe Error
  // ============================================================
  function createSafeError(message, name) {
    var error = new Error(message);
    error.name = name || 'Error';
    try { Object.setPrototypeOf(error, null); } catch(e) {}
    try { Object.freeze(error); } catch(e) {}
    return error;
  }

  // ============================================================
  // Validation Configuration
  // ============================================================
  // Parsed, not written as a literal: an override is a key of its own whatever the tool is called
  var validationConfig = JSON.parse(${safeJsonStringify(
    JSON.stringify({
      validateOperationNames: validationConfig.validateOperationNames,
      maxOperationsPerSecond: validationConfig.maxOperationsPerSecond,
      blockSuspiciousSequences: validationConfig.blockSuspiciousSequences,
      rapidEnumerationThreshold: validationConfig.rapidEnumerationThreshold,
      rapidEnumerationOverrides: validationConfig.rapidEnumerationOverrides,
    }),
  )});

  ${
    validationConfig.allowedOperationPatternSource
      ? `var allowedOperationPattern = new RegExp(${safeJsonStringify(validationConfig.allowedOperationPatternSource)}, ${safeJsonStringify(validationConfig.allowedOperationPatternFlags || '')});`
      : ''
  }

  ${
    validationConfig.blockedOperationPatternSources
      ? `var blockedOperationPatterns = [${validationConfig.blockedOperationPatternSources
          .map(
            (src, i) =>
              `new RegExp(${safeJsonStringify(src)}, ${safeJsonStringify(validationConfig.blockedOperationPatternFlags?.[i] || '')})`,
          )
          .join(',')}];`
      : ''
  }

  // Suspicious pattern detectors
  var suspiciousPatterns = ${patternDetectorsCode};

  // Operation history for pattern detection
  var operationHistory = [];

  // Tool call counter
  var toolCallCount = 0;

  // Tool calls forwarded to the host and not yet answered; the timeout is paused while any are.
  var pendingHostCalls = 0;

  // ============================================================
  // Validation Logic (ported from parent-vm-bootstrap.ts)
  // ============================================================
  function validateOperation(operationName, args) {
    var now = Date.now();

    // Sliding window cleanup
    while (operationHistory.length > 0 && now - operationHistory[0].timestamp > 2000) {
      operationHistory.shift();
    }

    // Rate limiting
    var recentOps = operationHistory.filter(function(h) { return now - h.timestamp < 1000; });
    if (recentOps.length >= validationConfig.maxOperationsPerSecond) {
      throw createSafeError('Operation rate limit exceeded (' + validationConfig.maxOperationsPerSecond + ' operations/second)');
    }

    // Name validation
    if (typeof operationName !== 'string' || !operationName) {
      throw createSafeError('Operation name must be a non-empty string', 'TypeError');
    }
    if (operationName.length > ${MAX_TOOL_NAME_LENGTH}) {
      throw createSafeError('Tool name must be at most ${MAX_TOOL_NAME_LENGTH} characters', 'TypeError');
    }

    // Whitelist check
    if (validationConfig.validateOperationNames && typeof allowedOperationPattern !== 'undefined') {
      allowedOperationPattern.lastIndex = 0;
      if (!allowedOperationPattern.test(operationName)) {
        throw createSafeError('Operation "' + operationName + '" does not match allowed pattern');
      }
    }

    // Blacklist check
    if (typeof blockedOperationPatterns !== 'undefined') {
      for (var i = 0; i < blockedOperationPatterns.length; i++) {
        blockedOperationPatterns[i].lastIndex = 0;
        if (blockedOperationPatterns[i].test(operationName)) {
          throw createSafeError('Operation "' + operationName + '" matches blocked pattern');
        }
      }
    }

    // Suspicious sequence detection. A detector that throws refuses the call.
    if (validationConfig.blockSuspiciousSequences) {
      for (var j = 0; j < suspiciousPatterns.length; j++) {
        var pattern = suspiciousPatterns[j];
        var detected;
        try { detected = !!pattern.detect(operationName, args, operationHistory); }
        catch(e) {
          throw createSafeError('Suspicious pattern detector failed: ' + pattern.description + ' [' + pattern.id + ']');
        }
        if (detected) {
          throw createSafeError('Suspicious pattern detected: ' + pattern.description + ' [' + pattern.id + ']');
        }
      }
    }
  }

  // ============================================================
  // Message Sending
  // ============================================================
  function sendToHost(msg) {
    msg.__enclave_msg__ = true;
    msg.requestId = requestId;
    try { window.parent.postMessage(msg, '*'); } catch(e) {}
  }

  var innerFrame = null;

  function sendToInner(msg) {
    msg.__enclave_msg__ = true;
    msg.requestId = requestId;
    if (innerFrame && innerFrame.contentWindow) {
      try { innerFrame.contentWindow.postMessage(msg, '*'); } catch(e) {}
    }
  }

  // ============================================================
  // Message Relay Logic (Three-Hop)
  // ============================================================
  window.addEventListener('message', function(event) {
    var data = event.data;
    if (!data || data.__enclave_msg__ !== true) return;
    if (completed) return;

    var fromInner = (innerFrame && event.source === innerFrame.contentWindow);
    var fromHost = (event.source === window.parent);
    if (data.requestId !== requestId) return;

    // Messages from inner iframe (tool-call, result, console)
    if (data.type === 'tool-call') {
      if (!fromInner) return;
      // Validate before forwarding to host
      try {
        // Double sanitize args
        var sanitizedArgs;
        try { sanitizedArgs = JSON.parse(JSON.stringify(data.args)); }
        catch(e) { throw createSafeError('Tool arguments must be JSON-serializable'); }

        toolCallCount++;
        validateOperation(data.toolName, sanitizedArgs);

        // Record in history
        operationHistory.push({
          operationName: data.toolName,
          timestamp: Date.now(),
          argKeys: sanitizedArgs && typeof sanitizedArgs === 'object' ? Object.keys(sanitizedArgs) : []
        });

        // Forward validated tool call to host
        if (pendingHostCalls === 0) pauseTimeout();
        pendingHostCalls++;
        sendToHost({
          type: 'tool-call',
          callId: data.callId,
          toolName: data.toolName,
          args: sanitizedArgs
        });
      } catch(error) {
        // Validation failed - send error back to inner as tool-response
        sendToInner({
          type: 'tool-response',
          callId: data.callId,
          error: {
            name: (error && error.name) ? String(error.name) : 'ValidationError',
            message: (error && error.message) ? String(error.message) : 'Validation failed'
          }
        });
      }
    }
    else if (data.type === 'result') {
      if (!fromInner) return;
      // Forward execution result to host
      completed = true;
      sendToHost({
        type: 'result',
        success: data.success,
        value: data.value,
        error: data.error,
        stats: data.stats
      });
    }
    else if (data.type === 'console') {
      if (!fromInner) return;
      // Forward console output to host
      sendToHost({
        type: 'console',
        level: data.level,
        args: data.args
      });
    }
    else if (data.type === 'tool-response') {
      if (!fromHost) return;
      if (pendingHostCalls > 0) {
        pendingHostCalls--;
        if (pendingHostCalls === 0) resumeTimeout();
      }
      // Message from host - forward tool response to inner
      sendToInner({
        type: 'tool-response',
        callId: data.callId,
        result: data.result,
        error: data.error,
        toolError: data.toolError === true
      });
    }
    else if (data.type === 'abort') {
      if (!fromHost) return;
      // Abort from host - forward to inner and destroy it
      aborted = true;
      sendToInner({ type: 'abort' });
      // Remove inner iframe for hard termination
      if (innerFrame && innerFrame.parentNode) {
        innerFrame.parentNode.removeChild(innerFrame);
        innerFrame = null;
      }
    }
  });

  // ============================================================
  // Create Inner Iframe
  // ============================================================
  var innerHtml = ${safeJsonStringify(innerHtml)};

  innerFrame = document.createElement('iframe');
  innerFrame.sandbox = 'allow-scripts';
  innerFrame.srcdoc = innerHtml;
  innerFrame.style.cssText = 'position:absolute;width:0;height:0;border:none;overflow:hidden;';
  document.body.appendChild(innerFrame);

  // Signal ready to host
  sendToHost({ type: 'ready' });

  // ============================================================
  // Timeout Handling
  // ============================================================
  // Bounds the script's own running time: paused while a tool call waits for the host, as
  // @enclave-vm/core never cuts off a tool call in progress. Measured on the monotonic clock, so
  // a system clock change cannot stretch or cut the budget; Date.now() is only for the stats.
  var timeout = ${numberLiteral('timeout', config.timeout)};
  var startTime = Date.now();
  var remainingTime = timeout;
  var timeoutResumedAt = 0;
  var timeoutTimer = null;

  function resumeTimeout() {
    if (completed || timeoutTimer !== null) return;
    timeoutResumedAt = performance.now();
    timeoutTimer = setTimeout(onTimeout, Math.min(Math.max(0, remainingTime), ${MAX_TIMER_DELAY_MS}));
  }

  function pauseTimeout() {
    if (timeoutTimer === null) return;
    clearTimeout(timeoutTimer);
    timeoutTimer = null;
    remainingTime -= performance.now() - timeoutResumedAt;
  }

  function onTimeout() {
    timeoutTimer = null;
    if (completed) return;
    completed = true;
    // Hard kill inner iframe
    if (innerFrame && innerFrame.parentNode) {
      innerFrame.parentNode.removeChild(innerFrame);
      innerFrame = null;
    }
    sendToHost({
      type: 'result',
      success: false,
      error: {
        name: 'TimeoutError',
        message: 'Execution timed out after ' + timeout + 'ms',
        code: 'EXECUTION_TIMEOUT'
      },
      stats: {
        duration: Date.now() - startTime,
        toolCallCount: toolCallCount,
        iterationCount: 0,
        startTime: startTime,
        endTime: Date.now()
      }
    });
  }

  resumeTimeout();
})();
`.trim();
}

/**
 * Dangerous patterns that should not appear in detectBody.
 */
const DANGEROUS_BODY_PATTERNS = [
  /\bfunction\s+[a-zA-Z_$][a-zA-Z0-9_$]*\s*\(/g, // Named function declarations
  /\bclass\s+[a-zA-Z_$]/g, // Class declarations
  /\brequire\s*\(/g, // CommonJS require
  /\bimport\s*\(/g, // Dynamic import
  /\bimport\s+/g, // Static import
  /\bglobal\b/g, // Global object
  /\bglobalThis\b/g, // GlobalThis object
  /\bprocess\b/g, // Node.js process
  /<\/script/gi, // Script tag breakout
  /<!--/g, // HTML comment injection
];

function validateDetectBody(detectBody: string, patternId: string): void {
  for (const pattern of DANGEROUS_BODY_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(detectBody)) {
      throw new Error(
        `Pattern "${patternId}": detectBody contains potentially dangerous code. ` +
          `Custom patterns should only contain detection logic, not function declarations, ` +
          `imports, or global object access.`,
      );
    }
  }
}

/**
 * Generate code for pattern detectors
 */
function generatePatternDetectors(patterns: SerializableSuspiciousPattern[]): string {
  if (patterns.length === 0) return '[]';

  for (const p of patterns) {
    validateDetectBody(p.detectBody, p.id);
  }

  const patternDefs = patterns
    .map(
      (p) =>
        `{ id: ${safeJsonStringify(p.id)}, description: ${safeJsonStringify(p.description)}, detect: function(operationName, args, history) { ${p.detectBody} } }`,
    )
    .join(',\n    ');

  return `[${patternDefs}]`;
}
