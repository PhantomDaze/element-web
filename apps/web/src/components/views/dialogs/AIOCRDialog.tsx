/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import React, { type JSX, useCallback, useEffect, useRef, useState } from "react";
import { type MatrixEvent } from "matrix-js-sdk/src/matrix";
import { InlineSpinner } from "@vector-im/compound-web";
import { copyPlainTextToClipboard } from "@element-hq/element-web-shared-utils";

import { _t } from "../../../languageHandler";
import { getOCRUserMessage, performOCR, type OCRResponse } from "../../../ai/ocr";
import BaseDialog from "./BaseDialog";
import DialogButtons from "../elements/DialogButtons";
import AccessibleButton from "../elements/AccessibleButton";

export interface AIOCRDialogProps {
    src: string | null;
    mxEvent?: MatrixEvent;
    name?: string;
    onFinished(this: void): void;
}

type OCRState =
    | { status: "loading" }
    | { status: "success"; result: OCRResponse }
    | { status: "error"; message: string };

type CopyState = "idle" | "copied" | "failed";

/**
 * AI OCR 识别结果弹窗。
 * 挂载后自动对图片执行 OCR，识别结果仅用于展示和复制，不会写回房间。
 */
export const AIOCRDialog: React.FC<AIOCRDialogProps> = ({ src, mxEvent, name, onFinished }) => {
    const [state, setState] = useState<OCRState>({ status: "loading" });
    const [copyState, setCopyState] = useState<CopyState>("idle");
    const mountedRef = useRef(true);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    useEffect(() => {
        let cancelled = false;
        const controller = new AbortController();
        setState({ status: "loading" });
        setCopyState("idle");

        performOCR(src, mxEvent, name, controller.signal)
            .then((result) => {
                // 弹窗已关闭时忽略异步结果
                if (cancelled) return;
                setState({ status: "success", result });
            })
            .catch((error: unknown) => {
                if (cancelled) return;
                setState({ status: "error", message: getOCRUserMessage(error) });
            });

        return () => {
            cancelled = true;
            controller.abort();
        };
    }, [src, mxEvent, name]);

    const onClose = useCallback((): void => {
        onFinished();
    }, [onFinished]);

    const onCopyClick = useCallback(async (): Promise<void> => {
        if (state.status !== "success" || !state.result.text) return;
        const copied = await copyPlainTextToClipboard(state.result.text);
        if (!mountedRef.current) return;
        setCopyState(copied ? "copied" : "failed");
    }, [state]);

    let content: JSX.Element;
    if (state.status === "loading") {
        content = (
            <div className="mx_AIOCRDialog_loading" role="status">
                <InlineSpinner size={24} />
                <span>{_t("neboer|ocr|loading")}</span>
            </div>
        );
    } else if (state.status === "error") {
        content = (
            <p className="mx_AIOCRDialog_error" role="alert">
                {state.message}
            </p>
        );
    } else {
        const { result } = state;
        const hasMeta = Boolean(result.provider) || Boolean(result.model);
        content = (
            <>
                {result.text ? (
                    <pre
                        className="mx_AIOCRDialog_result"
                        role="textbox"
                        aria-readonly="true"
                        aria-multiline="true"
                        aria-label={_t("neboer|ocr|result_label")}
                        tabIndex={0}
                    >
                        {result.text}
                    </pre>
                ) : (
                    <p className="mx_AIOCRDialog_empty">{_t("neboer|ocr|empty_result")}</p>
                )}
                {hasMeta && (
                    <div className="mx_AIOCRDialog_meta">
                        {result.provider && <span>{_t("neboer|ocr|provider", { provider: result.provider })}</span>}
                        {result.model && <span>{_t("neboer|ocr|model", { model: result.model })}</span>}
                    </div>
                )}
                {result.text && (
                    <div className="mx_AIOCRDialog_actions">
                        {copyState === "copied" && (
                            <span className="mx_AIOCRDialog_copyStatus" role="status">
                                {_t("neboer|ocr|copied")}
                            </span>
                        )}
                        {copyState === "failed" && (
                            <span className="mx_AIOCRDialog_error" role="alert">
                                {_t("neboer|ocr|copy_failed")}
                            </span>
                        )}
                        <AccessibleButton kind="secondary" onClick={onCopyClick}>
                            {_t("neboer|ocr|copy")}
                        </AccessibleButton>
                    </div>
                )}
            </>
        );
    }

    return (
        <BaseDialog
            className="mx_AIOCRDialog"
            onFinished={onClose}
            title={_t("neboer|ocr|title")}
            contentId="mx_AIOCRDialog_content"
            fixedWidth={true}
        >
            <div id="mx_AIOCRDialog_content" className="mx_Dialog_content mx_AIOCRDialog_content">
                <p className="mx_AIOCRDialog_note">{_t("neboer|ocr|privacy_note")}</p>
                {content}
            </div>
            <DialogButtons
                primaryButton={_t("action|close")}
                hasCancel={false}
                onPrimaryButtonClick={onClose}
                focus={true}
            />
        </BaseDialog>
    );
};

export default AIOCRDialog;
