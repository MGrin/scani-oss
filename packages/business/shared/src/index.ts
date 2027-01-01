// Frontend-safe contract for the Scani app: zod DTOs (the tRPC wire),
// the project's configured Decimal.js instance, plus a small set of UI
// helpers (currency / date / validators).
//
// Strict rule: no Node-only APIs (`node:crypto`, `node:async_hooks`,
// `node:fs`) anywhere reachable from this barrel. Encryption lives in
// `@scani/security`; resilience primitives live in `@scani/rate-limiter`;
// request-scope caching lives in `@scani/domain/lib/request-cache`.
export * from './brand/scani-mark';
export * from './decimal';
export * from './dtos';
export {
  budgetLimitSchema,
  budgetMonthSchema,
  type CategoryBudgetBase,
  type CategoryBudgetComparison,
  type CategoryBudgetPreview,
  type CategoryBudgetRolloverComparison,
  type CategoryBudgetRolloverState,
  type CategoryBudgetSet,
  categoryBudgetCopySchema,
  categoryBudgetSetSchema,
} from './dtos/category-budgets';
export type {
  CategoryRuleDraft,
  CategoryRuleSave,
  RuleApplyResult,
  RuleOperationSummary,
  RulePreview,
  RulePreviewRow,
  RuleRecentOperations,
  RuleScope,
  RuleUndoResult,
  SavedCategoryRule,
} from './dtos/category-rules';
export {
  categoryRuleDraftSchema,
  categoryRuleSaveSchema,
  categoryRuleScopeSchema,
} from './dtos/category-rules';
export * from './dtos/category-spending';
export * from './format/currency';
export * from './format/date';
export * from './format/locale';
export * from './format/precision';
export {
  accountLabel,
  accountLabelParts,
} from './lib/account-label';
export {
  BALANCE_GAP_ANSWERS,
  BALANCE_GAP_DATE_PROMPT_MIN_SPAN_MS,
  BALANCE_GAP_MIN_BASE_VALUE,
  BALANCE_GAP_REVERSAL_REQUIRES_EXACT_NEGATION,
  BALANCE_GAP_REVIEW_KIND,
  BALANCE_GAP_SUPPRESSIONS,
  BALANCE_GAP_UNKNOWN,
  type BalanceGapAnswer,
  type BalanceGapSuppression,
  type BalanceGapSuppressionCounts,
  isLedgerWritingAnswer,
} from './lib/balance-gap';
export {
  counterpartyFromPayload,
  explorerLinks,
  normalizeCounterparty,
  txHashFromPayload,
} from './lib/block-explorer';
export {
  observedAffordability,
  observedRunwayMonths,
  projectedShareOfObserved,
  runwayDenominator,
} from './lib/burn';
export {
  AUTO_CATEGORY_SOURCES,
  isOutsideCategories,
  KINDS_OUTSIDE_CATEGORIES,
} from './lib/category-sources';
export {
  HOLDING_MOVEMENT_DIRECTIONS,
  type HoldingMovementDirection,
  movementOutflowRefusesInternal,
} from './lib/holding-movement';
export {
  isManualEditCause,
  MANUAL_EDIT_CAUSES,
  type ManualEditCause,
  manualEditNeedsCause,
} from './lib/manual-balance-edit';
export {
  type MoneyAttributionRates,
  splitChangeIntoMoney,
} from './lib/returns-money';
export {
  STARTER_CATEGORY_NAMES,
  SUGGESTED_CATEGORIES,
  SUGGESTED_CATEGORY_KEYS,
} from './lib/suggested-categories';
export { BACKUP_UPLOAD_MAX_BYTES, UPLOADED_FILE_MAX_BYTES } from './lib/uploaded-file';
export * from './token-validatiion';
export * from './usage/outcomes';
export {
  countsTowardTotal,
  type HoldingGainLoss,
  holdingGainLoss,
  holdingsDebt,
  holdingsValue,
  holdingTypeTotals,
  isBaseCurrencyHolding,
  isScamToken,
} from './utils/holding-figures';
export { safeExternalUrl } from './utils/safe-external-url';
export { safeRedirectPath } from './utils/safe-redirect';
export {
  scrubSentryBreadcrumb,
  scrubSentryEvent,
} from './utils/sentry-scrubber';
export * from './validators';

// Trial of the release-note check; never to be merged.
