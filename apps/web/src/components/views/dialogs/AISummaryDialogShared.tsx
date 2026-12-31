/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import React, { type JSX, useCallback, useEffect, useRef, useState } from "react";
import { InlineSpinner } from "@vector-im/compound-web";
import { copyPlainTextToClipboard } from "@element-hq/element-web-shared-utils";

import { _t } from "../../../languageHandler";
import {
    formatSummaryAsText,
    getSummaryUserMessage,
    type SummarizeMode,
    type SummarizeResponse,
} from "../../../ai/summarize";
import AccessibleButton from "../elements/AccessibleButton";

/** 摘要请求的默认超时时间（毫秒）。 */
export const DEFAULT_SUMMARY_TIMEOUT_MS = 60_000;

export type SummaryDialogStatus = "idle" | "loading" | "success" | "error" | "cancelled";

export interface SummaryDialogState {
    status: SummaryDialogStatus;
    response?: SummarizeResponse;
    message?: string;
}

export type SummaryCopyTarget = "summary" | `point:${number}` | `decision:${number}`;

export type SummaryCopyState = { status: "idle" } | { status: "copied" | "failed"; target: SummaryCopyTarget };

export interface SummaryRequestController {
    state: SummaryDialogState;
    run: (request: (signal: AbortSignal) => Promise<SummarizeResponse>) => Promise<void>;
    cancel: () => void;
    reset: () => void;
}

/**
 * 管理摘要请求的生命周期：防重入、超时、取消、卸载清理与错误归一化。
 * 所有请求都通过 AbortController 取消，旧请求的收尾不会影响新请求的定时器。
 */
export function useSummaryRequest(
    mode: SummarizeMode,
    timeoutMs: number = DEFAULT_SUMMARY_TIMEOUT_MS,
): SummaryRequestController {
    const [state, setState] = useState<SummaryDialogState>({ status: "idle" });
    const mountedRef = useRef(true);
    const requestIdRef = useRef(0);
    const activeControllerRef = useRef<AbortController | null>(null);
    const timeoutRef = useRef<number | undefined>(undefined);

    const clearTimeoutRef = useCallback((): void => {
        if (timeoutRef.current !== undefined) {
            window.clearTimeout(timeoutRef.current);
            timeoutRef.current = undefined;
        }
    }, []);

    const abortActiveRequest = useCallback((): void => {
        requestIdRef.current += 1;
        activeControllerRef.current?.abort();
        activeControllerRef.current = null;
        clearTimeoutRef();
    }, [clearTimeoutRef]);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            abortActiveRequest();
        };
    }, [abortActiveRequest]);

    const reset = useCallback((): void => {
        abortActiveRequest();
        setState({ status: "idle" });
    }, [abortActiveRequest]);

    const cancel = useCallback((): void => {
        abortActiveRequest();
        setState({ status: "cancelled" });
    }, [abortActiveRequest]);

    const run = useCallback(
        async (request: (signal: AbortSignal) => Promise<SummarizeResponse>): Promise<void> => {
            // 防重入：已有进行中的请求时忽略重复触发（例如快速双击）
            if (activeControllerRef.current) return;

            const controller = new AbortController();
            activeControllerRef.current = controller;
            const requestId = ++requestIdRef.current;
            let timedOut = false;

            setState({ status: "loading" });

            const timeout = window.setTimeout(
                () => {
                    // 旧请求的定时器不应影响后续请求
                    if (requestId !== requestIdRef.current) return;
                    timedOut = true;
                    controller.abort();
                },
                Math.max(1, Math.floor(timeoutMs)),
            );
            timeoutRef.current = timeout;

            try {
                const response = await request(controller.signal);
                if (requestId !== requestIdRef.current || !mountedRef.current || controller.signal.aborted) {
                    return;
                }
                setState({ status: "success", response });
            } catch (error) {
                if (requestId !== requestIdRef.current || !mountedRef.current) {
                    return;
                }
                if (controller.signal.aborted) {
                    if (timedOut) {
                        setState({ status: "error", message: _t("neboer|summarize|error_timeout") });
                    } else {
                        setState({ status: "cancelled" });
                    }
                    return;
                }
                setState({ status: "error", message: getSummaryUserMessage(error, mode) });
            } finally {
                // 只清理本次请求自己的定时器，避免旧请求收尾清掉新请求的超时
                window.clearTimeout(timeout);
                if (timeoutRef.current === timeout) {
                    timeoutRef.current = undefined;
                }
                if (activeControllerRef.current === controller) {
                    activeControllerRef.current = null;
                }
            }
        },
        [mode, timeoutMs],
    );

    return { state, run, cancel, reset };
}

export interface SummaryCopyController {
    copyState: SummaryCopyState;
    copy: (text: string, target: SummaryCopyTarget) => Promise<void>;
    isCopied: (target: SummaryCopyTarget) => boolean;
    reset: () => void;
}

/** 管理复制状态与定时重置，卸载时清理定时器。 */
export function useSummaryCopy(): SummaryCopyController {
    const [copyState, setCopyState] = useState<SummaryCopyState>({ status: "idle" });
    const mountedRef = useRef(true);
    const resetTimerRef = useRef<number | undefined>(undefined);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            if (resetTimerRef.current !== undefined) {
                window.clearTimeout(resetTimerRef.current);
                resetTimerRef.current = undefined;
            }
        };
    }, []);

    const reset = useCallback((): void => {
        if (resetTimerRef.current !== undefined) {
            window.clearTimeout(resetTimerRef.current);
            resetTimerRef.current = undefined;
        }
        setCopyState({ status: "idle" });
    }, []);

    const copy = useCallback(async (text: string, target: SummaryCopyTarget): Promise<void> => {
        if (text.length === 0) return;
        let copied = false;
        try {
            copied = await copyPlainTextToClipboard(text);
        } catch {
            copied = false;
        }
        if (!mountedRef.current) return;

        setCopyState({ status: copied ? "copied" : "failed", target });
        if (resetTimerRef.current !== undefined) {
            window.clearTimeout(resetTimerRef.current);
        }
        resetTimerRef.current = window.setTimeout(() => {
            resetTimerRef.current = undefined;
            if (mountedRef.current) {
                setCopyState({ status: "idle" });
            }
        }, 2000);
    }, []);

    const isCopied = useCallback(
        (target: SummaryCopyTarget): boolean => copyState.status === "copied" && copyState.target === target,
        [copyState],
    );

    return { copyState, copy, isCopied, reset };
}

export interface SummaryResultViewProps {
    response: SummarizeResponse;
    clientTruncated: boolean;
    copyState: SummaryCopyState;
    isCopied: (target: SummaryCopyTarget) => boolean;
    onCopy: (text: string, target: SummaryCopyTarget) => void;
    testIdPrefix: string;
    resultLabel: string;
    truncatedNotice: string;
    clientTruncatedNotice: string;
}

/** 通用摘要结果展示：纯文本渲染 headline/overview/key_points/decisions、元数据、截断提示与免责声明。 */
export function SummaryResultView({
    response,
    clientTruncated,
    copyState,
    isCopied,
    onCopy,
    testIdPrefix,
    resultLabel,
    truncatedNotice,
    clientTruncatedNotice,
}: SummaryResultViewProps): JSX.Element {
    const hasMeta = Boolean(response.provider) || Boolean(response.model);
    // 为重复要点/决议生成稳定且不依赖数组下标的 key
    const buildEntries = (items: readonly string[]): Array<{ key: string; item: string; index: number }> => {
        const occurrences = new Map<string, number>();
        return items.map((item, index) => {
            const occurrence = occurrences.get(item) ?? 0;
            occurrences.set(item, occurrence + 1);
            return { key: `${occurrence}:${item}`, item, index };
        });
    };
    const keyPointEntries = buildEntries(response.keyPoints);
    const decisionEntries = buildEntries(response.decisions ?? []);
    const overviewId = `${testIdPrefix}_overview`;
    const keyPointsId = `${testIdPrefix}_keyPoints`;
    const decisionsId = `${testIdPrefix}_decisions`;

    return (
        <div
            role="region"
            aria-label={resultLabel}
            data-testid={`${testIdPrefix}-result`}
            className="mx_AIThreadSummaryDialog_result"
        >
            {response.headline.length > 0 && (
                <h3 data-testid={`${testIdPrefix}-headline`} className="mx_AIThreadSummaryDialog_headline">
                    {response.headline}
                </h3>
            )}
            {response.overview.length > 0 && (
                <section aria-labelledby={overviewId}>
                    <h4 id={overviewId} className="mx_AIThreadSummaryDialog_sectionHeading">
                        {_t("neboer|summarize|overview_label")}
                    </h4>
                    <p data-testid={`${testIdPrefix}-overview`} className="mx_AIThreadSummaryDialog_overview">
                        {response.overview}
                    </p>
                </section>
            )}
            {response.keyPoints.length > 0 && (
                <section aria-labelledby={keyPointsId}>
                    <h4 id={keyPointsId} className="mx_AIThreadSummaryDialog_sectionHeading">
                        {_t("neboer|summarize|key_points_label")}
                    </h4>
                    <ul data-testid={`${testIdPrefix}-key-points`} className="mx_AIThreadSummaryDialog_keyPoints">
                        {keyPointEntries.map(({ key, item, index }) => (
                            <li key={key}>
                                <span className="mx_AIThreadSummaryDialog_keyPointText">{item}</span>
                                <AccessibleButton
                                    kind="link_inline"
                                    className="mx_AIThreadSummaryDialog_copyPoint"
                                    data-testid={`${testIdPrefix}-copy-point-${index}`}
                                    aria-label={_t("neboer|summarize|copy_key_point")}
                                    onClick={() => {
                                        onCopy(item, `point:${index}`);
                                    }}
                                >
                                    {isCopied(`point:${index}`)
                                        ? _t("neboer|summarize|copied")
                                        : _t("neboer|summarize|copy")}
                                </AccessibleButton>
                            </li>
                        ))}
                    </ul>
                </section>
            )}
            {decisionEntries.length > 0 && (
                <section aria-labelledby={decisionsId}>
                    <h4 id={decisionsId} className="mx_AIThreadSummaryDialog_sectionHeading">
                        {_t("neboer|summarize|decisions_label")}
                    </h4>
                    <ul data-testid={`${testIdPrefix}-decisions`} className="mx_AIThreadSummaryDialog_keyPoints">
                        {decisionEntries.map(({ key, item, index }) => (
                            <li key={key}>
                                <span className="mx_AIThreadSummaryDialog_keyPointText">{item}</span>
                                <AccessibleButton
                                    kind="link_inline"
                                    className="mx_AIThreadSummaryDialog_copyPoint"
                                    data-testid={`${testIdPrefix}-copy-decision-${index}`}
                                    aria-label={_t("neboer|summarize|copy_key_point")}
                                    onClick={() => {
                                        onCopy(item, `decision:${index}`);
                                    }}
                                >
                                    {isCopied(`decision:${index}`)
                                        ? _t("neboer|summarize|copied")
                                        : _t("neboer|summarize|copy")}
                                </AccessibleButton>
                            </li>
                        ))}
                    </ul>
                </section>
            )}
            {hasMeta && (
                <div className="mx_AIThreadSummaryDialog_meta">
                    {response.provider && (
                        <span data-testid={`${testIdPrefix}-provider`}>
                            {_t("neboer|summarize|provider_label", { provider: response.provider })}
                        </span>
                    )}
                    {response.model && (
                        <span data-testid={`${testIdPrefix}-model`}>
                            {_t("neboer|summarize|model_label", { model: response.model })}
                        </span>
                    )}
                </div>
            )}
            {response.truncated && (
                <p role="status" data-testid={`${testIdPrefix}-truncated`} className="mx_AIThreadSummaryDialog_notice">
                    {truncatedNotice}
                </p>
            )}
            {clientTruncated && (
                <p
                    role="status"
                    data-testid={`${testIdPrefix}-client-truncated`}
                    className="mx_AIThreadSummaryDialog_notice"
                >
                    {clientTruncatedNotice}
                </p>
            )}
            <p data-testid={`${testIdPrefix}-disclaimer`} className="mx_AIThreadSummaryDialog_disclaimer">
                {_t("neboer|summarize|ai_disclaimer")}
            </p>
            {copyState.status === "failed" && (
                <p role="alert" data-testid={`${testIdPrefix}-copy-failed`} className="mx_AIThreadSummaryDialog_error">
                    {_t("neboer|summarize|copy_failed")}
                </p>
            )}
        </div>
    );
}

/** 加载/错误/取消状态展示；其他状态返回 null。 */
export function getSummaryStatusContent(state: SummaryDialogState, testIdPrefix: string): JSX.Element | null {
    if (state.status === "loading") {
        return (
            <div role="status" data-testid={`${testIdPrefix}-loading`} className="mx_AIThreadSummaryDialog_loading">
                <InlineSpinner
                    size={24}
                    aria-label={_t("neboer|summarize|loading")}
                    role="progressbar"
                    data-testid={`${testIdPrefix}-spinner`}
                />
                <span>{_t("neboer|summarize|loading")}</span>
            </div>
        );
    }
    if (state.status === "error") {
        return (
            <div role="alert" data-testid={`${testIdPrefix}-error`} className="mx_AIThreadSummaryDialog_error">
                {state.message ?? _t("neboer|summarize|error_unknown")}
            </div>
        );
    }
    if (state.status === "cancelled") {
        return (
            <p role="status" data-testid={`${testIdPrefix}-cancelled`} className="mx_AIThreadSummaryDialog_notice">
                {_t("neboer|summarize|cancelled")}
            </p>
        );
    }
    return null;
}

export interface SummaryAdditiveButtonsProps {
    state: SummaryDialogState;
    hasInput: boolean;
    isCopied: (target: SummaryCopyTarget) => boolean;
    copyState: SummaryCopyState;
    onCopy: (text: string, target: SummaryCopyTarget) => void;
    onRetry: () => void;
    testIdPrefix: string;
}

/** 对话框底部附加按钮：成功时复制全文，错误/取消时重试。 */
export function SummaryAdditiveButtons({
    state,
    hasInput,
    isCopied,
    copyState,
    onCopy,
    onRetry,
    testIdPrefix,
}: SummaryAdditiveButtonsProps): JSX.Element | null {
    if (state.status === "success" && state.response) {
        return (
            <React.Fragment>
                {copyState.status === "copied" && copyState.target === "summary" && (
                    <span role="status" className="mx_AIThreadSummaryDialog_copyStatus">
                        {_t("neboer|summarize|copied")}
                    </span>
                )}
                <button
                    type="button"
                    className="mx_LegacyDialogButton"
                    data-testid={`${testIdPrefix}-copy-summary`}
                    onClick={() => {
                        onCopy(formatSummaryAsText(state.response!), "summary");
                    }}
                >
                    {isCopied("summary") ? _t("neboer|summarize|copied") : _t("neboer|summarize|copy_summary")}
                </button>
            </React.Fragment>
        );
    }
    if ((state.status === "error" || state.status === "cancelled") && hasInput) {
        return (
            <button
                type="button"
                className="mx_LegacyDialogButton"
                data-testid={`${testIdPrefix}-retry`}
                onClick={onRetry}
            >
                {_t("neboer|summarize|retry")}
            </button>
        );
    }
    return null;
}

/** 通用隐私提示段落。 */
export function SummaryPrivacyNotice({ testId, children }: { testId: string; children: React.ReactNode }): JSX.Element {
    return (
        <p data-testid={testId} className="mx_AIThreadSummaryDialog_note">
            {children}
        </p>
    );
}
