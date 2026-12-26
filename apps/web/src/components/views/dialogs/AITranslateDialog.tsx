/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import React, { type JSX, useEffect, useRef, useState } from "react";
import { type MatrixEvent } from "matrix-js-sdk/src/matrix";
import { InlineSpinner } from "@vector-im/compound-web";
import { copyPlainTextToClipboard } from "@element-hq/element-web-shared-utils";

import { _t } from "../../../languageHandler";
import { AITranslateError, translateMessage } from "../../../ai/translate";
import BaseDialog from "./BaseDialog";
import DialogButtons from "../elements/DialogButtons";

export interface AITranslateDialogProps {
    mxEvent: MatrixEvent;
    onFinished: () => void;
}

type TranslateState =
    | { status: "loading" }
    | { status: "success"; translation: string; provider?: string; model?: string }
    | { status: "error"; message: string };

/** 将翻译错误映射为界面可读的提示文案。 */
function describeTranslateError(error: unknown): string {
    if (error instanceof AITranslateError) {
        if (error.kind === "disabled") {
            return _t("neboer|translate|error_ai_disabled");
        }
        if (error.kind === "not-translatable") {
            return _t("neboer|translate|error_not_translatable");
        }
        if (error.kind === "invalid-response") {
            return _t("neboer|translate|error_unknown");
        }
        return _t("neboer|translate|error_failed", { error: error.detail ?? error.message });
    }
    if (error instanceof Error && error.message) {
        return _t("neboer|translate|error_failed", { error: error.message });
    }
    return _t("neboer|translate|error_unknown");
}

/**
 * AI 翻译结果弹窗：挂载后自动请求翻译当前消息，仅展示结果，不写回房间。
 */
export default function AITranslateDialog({ mxEvent, onFinished }: AITranslateDialogProps): JSX.Element {
    const [state, setState] = useState<TranslateState>({ status: "loading" });
    const [copied, setCopied] = useState(false);
    const mountedRef = useRef(true);
    const copyResetTimerRef = useRef<number | undefined>(undefined);

    useEffect(() => {
        mountedRef.current = true;
        setState({ status: "loading" });
        setCopied(false);
        if (copyResetTimerRef.current !== undefined) {
            window.clearTimeout(copyResetTimerRef.current);
            copyResetTimerRef.current = undefined;
        }

        const controller = new AbortController();
        let active = true;

        void (async (): Promise<void> => {
            try {
                const response = await translateMessage(mxEvent, { signal: controller.signal });
                if (!active || !mountedRef.current) {
                    return;
                }
                setState({
                    status: "success",
                    translation: response.translation,
                    provider: response.provider,
                    model: response.model,
                });
            } catch (error) {
                if (!active || controller.signal.aborted || !mountedRef.current) {
                    return;
                }
                setState({ status: "error", message: describeTranslateError(error) });
            }
        })();

        return () => {
            active = false;
            controller.abort();
        };
    }, [mxEvent]);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            if (copyResetTimerRef.current !== undefined) {
                window.clearTimeout(copyResetTimerRef.current);
                copyResetTimerRef.current = undefined;
            }
        };
    }, []);

    const handleCopy = async (): Promise<void> => {
        if (state.status !== "success") {
            return;
        }
        const copied = await copyPlainTextToClipboard(state.translation);
        if (!copied || !mountedRef.current) {
            return;
        }
        setCopied(true);
        if (copyResetTimerRef.current !== undefined) {
            window.clearTimeout(copyResetTimerRef.current);
        }
        copyResetTimerRef.current = window.setTimeout(() => {
            copyResetTimerRef.current = undefined;
            if (mountedRef.current) {
                setCopied(false);
            }
        }, 2000);
    };

    let content: JSX.Element;
    if (state.status === "loading") {
        content = (
            <div
                role="status"
                style={{ display: "flex", alignItems: "center", gap: "12px" }}
                data-testid="ai-translate-loading"
            >
                <InlineSpinner
                    size={24}
                    aria-label={_t("neboer|translate|loading")}
                    role="progressbar"
                    data-testid="ai-translate-spinner"
                />
                <span>{_t("neboer|translate|loading")}</span>
            </div>
        );
    } else if (state.status === "error") {
        content = (
            <div
                role="alert"
                data-testid="ai-translate-error"
                style={{
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    userSelect: "text",
                    padding: "12px",
                    borderRadius: "8px",
                    color: "var(--cpd-color-text-critical-primary)",
                    background: "var(--cpd-color-bg-critical-subtle)",
                }}
            >
                {state.message}
            </div>
        );
    } else {
        content = (
            <React.Fragment>
                <pre
                    className="mx_AITranslateDialog_result"
                    data-testid="ai-translate-result"
                    role="textbox"
                    aria-readonly="true"
                    aria-multiline="true"
                    aria-label={_t("neboer|translate|title")}
                    tabIndex={0}
                    style={{
                        margin: 0,
                        font: "inherit",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                        userSelect: "text",
                        WebkitUserSelect: "text",
                        maxHeight: "40vh",
                        overflowY: "auto",
                        padding: "12px",
                        borderRadius: "8px",
                        border: "1px solid var(--cpd-color-border-interactive-secondary)",
                        background: "var(--cpd-color-bg-subtle-secondary)",
                    }}
                >
                    {state.translation}
                </pre>
                {(state.provider || state.model) && (
                    <div
                        className="mx_AITranslateDialog_meta"
                        style={{
                            display: "flex",
                            flexWrap: "wrap",
                            gap: "8px 16px",
                            marginTop: "12px",
                            color: "var(--cpd-color-text-secondary)",
                            fontSize: "0.875rem",
                        }}
                    >
                        {state.provider && (
                            <span data-testid="ai-translate-provider">
                                {_t("neboer|translate|provider_label", { provider: state.provider })}
                            </span>
                        )}
                        {state.model && (
                            <span data-testid="ai-translate-model">
                                {_t("neboer|translate|model_label", { model: state.model })}
                            </span>
                        )}
                    </div>
                )}
            </React.Fragment>
        );
    }

    return (
        <BaseDialog
            className="mx_AITranslateDialog"
            title={_t("neboer|translate|title")}
            onFinished={onFinished}
            contentId="mx_Dialog_content"
        >
            <div
                className="mx_Dialog_content"
                id="mx_Dialog_content"
                style={{ display: "flex", flexDirection: "column", gap: "12px" }}
            >
                <p
                    data-testid="ai-translate-privacy-notice"
                    style={{
                        margin: 0,
                        color: "var(--cpd-color-text-secondary)",
                        fontSize: "0.875rem",
                    }}
                >
                    {_t("neboer|translate|privacy_notice")}
                </p>
                {content}
            </div>
            <DialogButtons
                primaryButton={_t("neboer|translate|close")}
                hasCancel={false}
                onPrimaryButtonClick={onFinished}
                focus={true}
                additive={
                    state.status === "success" ? (
                        <button
                            type="button"
                            className="mx_LegacyDialogButton"
                            data-testid="ai-translate-copy"
                            onClick={handleCopy}
                        >
                            {copied ? _t("neboer|translate|copied") : _t("neboer|translate|copy")}
                        </button>
                    ) : undefined
                }
            />
        </BaseDialog>
    );
}
