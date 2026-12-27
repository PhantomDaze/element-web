/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import React, { type JSX, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type MatrixEvent } from "matrix-js-sdk/src/matrix";
import { InlineSpinner } from "@vector-im/compound-web";
import { GenericToast } from "@element-hq/web-shared-components";

import { _t } from "../../../languageHandler";
import ToastStore from "../../../stores/ToastStore";
import {
    type TodoAssignRequest,
    type TodoContext,
    type TodoTarget,
    TodoError,
    assignTodo,
    buildDefaultTodoTitle,
    buildTodoAssignRequest,
    extractTodoSource,
    fetchTodoContext,
    filterTodoTargets,
    isTodoAssignableEvent,
    parseLocalDueAt,
    resolveDefaultGroupId,
} from "../../../todo/todo";
import BaseDialog from "./BaseDialog";
import DialogButtons from "../elements/DialogButtons";
import Field from "../elements/Field";

export interface TodoAssignDialogProps {
    mxEvent: MatrixEvent;
    onFinished: () => void;
}

type LoadState =
    | { status: "not-assignable" }
    | { status: "loading" }
    | { status: "error"; message: string }
    | { status: "ready"; context: TodoContext };

type FormErrorField = "title" | "target" | "due" | null;

const LOADING_STYLE: React.CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: "12px",
    color: "var(--cpd-color-text-secondary)",
};

const ERROR_BOX_STYLE: React.CSSProperties = {
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    userSelect: "text",
    padding: "12px",
    borderRadius: "8px",
    color: "var(--cpd-color-text-critical-primary)",
    background: "var(--cpd-color-bg-critical-subtle)",
};

const CONTENT_STYLE: React.CSSProperties = {
    boxSizing: "border-box",
    width: "100%",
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
};

const HINT_STYLE: React.CSSProperties = {
    margin: 0,
    color: "var(--cpd-color-text-secondary)",
    fontSize: "0.875rem",
};

/** 将上下文加载异常映射为界面提示；仅 TodoError 的 detail 视为服务端错误详情。 */
function describeLoadError(error: unknown): string {
    if (error instanceof TodoError) {
        if (error.kind === "not_enabled") {
            return _t("neboer|todo|error_not_enabled");
        }
        if (error.kind === "unauthorized") {
            // 服务端会用 403 M_FORBIDDEN 携带可读原因（如未绑定、非组管理员），优先展示详情
            return error.detail
                ? _t("neboer|todo|error_load_failed", { error: error.detail })
                : _t("neboer|todo|error_unauthorized");
        }
        if (error.detail) {
            return _t("neboer|todo|error_load_failed", { error: error.detail });
        }
    }
    return _t("neboer|todo|error_load_unknown");
}

/** 将分派异常映射为界面提示，优先展示服务端返回的错误详情。 */
function describeAssignError(error: unknown): string {
    if (error instanceof TodoError) {
        if (error.kind === "not_enabled") {
            return _t("neboer|todo|error_not_enabled");
        }
        if (error.kind === "unauthorized") {
            // 服务端会用 403 M_FORBIDDEN 携带可读原因（如未绑定、非组管理员），优先展示详情
            return error.detail
                ? _t("neboer|todo|error_assign_failed", { error: error.detail })
                : _t("neboer|todo|error_unauthorized");
        }
        if (error.detail) {
            return _t("neboer|todo|error_assign_failed", { error: error.detail });
        }
        return _t("neboer|todo|error_assign_unknown");
    }
    return _t("neboer|todo|error_assign_unknown");
}

/** 目标选项文案：包含 todo 用户名与 Matrix ID，当前用户额外标注“我”。 */
function formatTargetLabel(target: TodoTarget, selfUsername: string | null): string {
    const base = target.matrix_user_id
        ? _t("neboer|todo|target_option_with_matrix_id", {
              username: target.username,
              matrixUserId: target.matrix_user_id,
          })
        : target.username;
    return target.username === selfUsername ? _t("neboer|todo|target_self", { target: base }) : base;
}

/**
 * 将消息分派为待办事项的弹窗。
 * 挂载后加载当前用户的待办上下文，已绑定时展示分派表单，未绑定时给出绑定指引。
 */
export const TodoAssignDialog: React.FC<TodoAssignDialogProps> = ({ mxEvent, onFinished }) => {
    const source = useMemo(() => (isTodoAssignableEvent(mxEvent) ? extractTodoSource(mxEvent) : null), [mxEvent]);

    const [loadState, setLoadState] = useState<LoadState>(() =>
        source ? { status: "loading" } : { status: "not-assignable" },
    );
    const [title, setTitle] = useState("");
    const [dueInput, setDueInput] = useState("");
    const [selectedGroupId, setSelectedGroupId] = useState("");
    const [selectedTargetId, setSelectedTargetId] = useState("");
    const [formError, setFormError] = useState<string | null>(null);
    const [formErrorField, setFormErrorField] = useState<FormErrorField>(null);
    const [submitting, setSubmitting] = useState(false);

    const mountedRef = useRef(true);
    const assignControllerRef = useRef<AbortController | null>(null);
    const formErrorRef = useRef<HTMLDivElement | null>(null);

    // 表单错误出现后将焦点移到错误提示框，便于键盘与读屏用户感知
    useEffect(() => {
        if (formError) {
            formErrorRef.current?.focus();
        }
    }, [formError]);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            assignControllerRef.current?.abort();
            assignControllerRef.current = null;
        };
    }, []);

    useEffect(() => {
        if (!source) {
            setLoadState({ status: "not-assignable" });
            return;
        }

        let cancelled = false;
        const controller = new AbortController();
        setLoadState({ status: "loading" });
        setTitle("");
        setDueInput("");
        setSelectedGroupId("");
        setSelectedTargetId("");
        setFormError(null);
        setFormErrorField(null);
        setSubmitting(false);

        fetchTodoContext({ signal: controller.signal })
            .then((context) => {
                if (cancelled || controller.signal.aborted) {
                    return;
                }
                const defaultGroupId = context.linked ? resolveDefaultGroupId(context.groups) : "";
                const defaultTargets = context.linked ? filterTodoTargets(context.targets, defaultGroupId) : [];
                setSelectedGroupId(defaultGroupId);
                setSelectedTargetId(defaultTargets[0]?.username ?? "");
                setTitle(buildDefaultTodoTitle(source.body));
                setLoadState({ status: "ready", context });
            })
            .catch((error: unknown) => {
                if (cancelled || controller.signal.aborted) {
                    return;
                }
                setLoadState({ status: "error", message: describeLoadError(error) });
            });

        return () => {
            cancelled = true;
            controller.abort();
        };
    }, [source]);

    const handleGroupChange = useCallback(
        (event: React.ChangeEvent<HTMLSelectElement>): void => {
            if (loadState.status !== "ready") {
                return;
            }
            const nextGroupId = event.target.value;
            const nextTargets = filterTodoTargets(loadState.context.targets, nextGroupId);
            setSelectedGroupId(nextGroupId);
            setSelectedTargetId(nextTargets[0]?.username ?? "");
        },
        [loadState],
    );

    const handleSubmit = useCallback(
        async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
            event.preventDefault();
            if (submitting || !source || loadState.status !== "ready") {
                return;
            }

            const context = loadState.context;
            if (!context.linked) {
                return;
            }

            if (title.trim().length === 0) {
                setFormError(_t("neboer|todo|error_title_required"));
                setFormErrorField("title");
                return;
            }

            const targets = filterTodoTargets(context.targets, selectedGroupId);
            const target = targets.find((candidate) => candidate.username === selectedTargetId);
            if (!target) {
                setFormError(_t("neboer|todo|error_target_required"));
                setFormErrorField("target");
                return;
            }

            if (!parseLocalDueAt(dueInput).valid) {
                setFormError(_t("neboer|todo|due_invalid"));
                setFormErrorField("due");
                return;
            }

            let request: TodoAssignRequest;
            try {
                request = buildTodoAssignRequest({
                    title,
                    content: source.body,
                    groupId: selectedGroupId,
                    assignedTo: target.username,
                    dueAtInput: dueInput,
                });
            } catch (error) {
                // 按结构化字段映射文案，避免依赖错误消息文本
                if (error instanceof TodoError && error.kind === "invalid_input") {
                    if (error.field === "title") {
                        setFormError(_t("neboer|todo|error_title_required"));
                        setFormErrorField("title");
                    } else if (error.field === "due") {
                        setFormError(_t("neboer|todo|due_invalid"));
                        setFormErrorField("due");
                    } else if (error.field === "assignee") {
                        setFormError(_t("neboer|todo|error_target_required"));
                        setFormErrorField("target");
                    } else {
                        setFormError(_t("neboer|todo|error_assign_unknown"));
                        setFormErrorField(null);
                    }
                } else {
                    setFormError(_t("neboer|todo|error_assign_unknown"));
                    setFormErrorField(null);
                }
                return;
            }

            setFormError(null);
            setFormErrorField(null);
            setSubmitting(true);
            const controller = new AbortController();
            assignControllerRef.current = controller;

            try {
                await assignTodo(request, { signal: controller.signal });
                if (!mountedRef.current || controller.signal.aborted) {
                    return;
                }
                const key = `todo-assign-success-${Date.now()}`;
                ToastStore.sharedInstance().addOrReplaceToast({
                    key,
                    title: _t("neboer|todo|toast_title"),
                    props: {
                        description: _t("neboer|todo|toast_success", { username: target.username }),
                        primaryLabel: _t("action|ok"),
                        onPrimaryClick: () => ToastStore.sharedInstance().dismissToast(key),
                    },
                    component: GenericToast,
                    priority: 100,
                });
                onFinished();
            } catch (error) {
                if (!mountedRef.current || controller.signal.aborted) {
                    return;
                }
                setSubmitting(false);
                setFormError(describeAssignError(error));
                setFormErrorField(null);
            } finally {
                if (assignControllerRef.current === controller) {
                    assignControllerRef.current = null;
                }
            }
        },
        [title, dueInput, selectedGroupId, selectedTargetId, submitting, source, loadState, onFinished],
    );

    const closeButtons = (
        <DialogButtons
            primaryButton={_t("neboer|todo|close")}
            hasCancel={false}
            onPrimaryButtonClick={onFinished}
            focus={true}
        />
    );

    let dialogBody: JSX.Element;

    if (loadState.status === "not-assignable") {
        dialogBody = (
            <>
                <div id="mx_TodoAssignDialog_content" className="mx_Dialog_content">
                    <div role="alert" data-testid="todo-assign-not-assignable" style={ERROR_BOX_STYLE}>
                        {_t("neboer|todo|error_not_assignable")}
                    </div>
                </div>
                {closeButtons}
            </>
        );
    } else if (loadState.status === "loading") {
        dialogBody = (
            <>
                <div id="mx_TodoAssignDialog_content" className="mx_Dialog_content">
                    <div role="status" data-testid="todo-assign-loading" style={LOADING_STYLE}>
                        <InlineSpinner
                            size={24}
                            aria-label={_t("neboer|todo|loading")}
                            role="progressbar"
                            data-testid="todo-assign-spinner"
                        />
                        <span>{_t("neboer|todo|loading")}</span>
                    </div>
                </div>
                {closeButtons}
            </>
        );
    } else if (loadState.status === "error") {
        dialogBody = (
            <>
                <div id="mx_TodoAssignDialog_content" className="mx_Dialog_content">
                    <div role="alert" data-testid="todo-assign-load-error" style={ERROR_BOX_STYLE}>
                        {loadState.message}
                    </div>
                </div>
                {closeButtons}
            </>
        );
    } else if (!loadState.context.linked) {
        dialogBody = (
            <>
                <div id="mx_TodoAssignDialog_content" className="mx_Dialog_content">
                    <p data-testid="todo-assign-unlinked" style={{ margin: 0 }}>
                        {_t("neboer|todo|unlinked_hint")}
                    </p>
                </div>
                {closeButtons}
            </>
        );
    } else if (source) {
        const context = loadState.context;
        const targets = filterTodoTargets(context.targets, selectedGroupId);
        const hasGroups = context.groups.length > 0;
        const hasTargets = targets.length > 0;
        const selectedTarget = targets.find((candidate) => candidate.username === selectedTargetId) ?? null;
        const canSubmit = hasGroups && hasTargets && selectedTarget !== null;

        dialogBody = (
            <form
                data-testid="todo-assign-form"
                onSubmit={handleSubmit}
                noValidate={true}
                aria-busy={submitting}
                style={{ display: "flex", flexDirection: "column", gap: "12px" }}
            >
                <div
                    id="mx_TodoAssignDialog_content"
                    className="mx_Dialog_content"
                    style={{ display: "flex", flexDirection: "column", gap: "12px" }}
                >
                    {hasGroups && (
                        <Field
                            element="select"
                            label={_t("neboer|todo|group_label")}
                            value={selectedGroupId}
                            onChange={handleGroupChange}
                            disabled={submitting}
                            data-testid="todo-assign-group"
                        >
                            {context.groups.map((group) => (
                                <option key={group.id} value={group.id}>
                                    {group.name || group.id}
                                </option>
                            ))}
                        </Field>
                    )}

                    {hasTargets ? (
                        <Field
                            element="select"
                            label={_t("neboer|todo|target_label")}
                            value={selectedTargetId}
                            onChange={(event) => setSelectedTargetId(event.target.value)}
                            disabled={submitting}
                            aria-invalid={formErrorField === "target" || undefined}
                            aria-describedby={formErrorField === "target" ? "mx_TodoAssignDialog_formError" : undefined}
                            data-testid="todo-assign-target"
                        >
                            {targets.map((target) => (
                                <option key={target.username} value={target.username}>
                                    {formatTargetLabel(target, context.username)}
                                </option>
                            ))}
                        </Field>
                    ) : (
                        <p data-testid="todo-assign-no-targets" style={HINT_STYLE}>
                            {_t("neboer|todo|no_targets")}
                        </p>
                    )}

                    <Field
                        element="input"
                        type="text"
                        label={_t("neboer|todo|title_label")}
                        value={title}
                        onChange={(event) => setTitle(event.target.value)}
                        required={true}
                        disabled={submitting}
                        aria-invalid={formErrorField === "title" || undefined}
                        aria-describedby={formErrorField === "title" ? "mx_TodoAssignDialog_formError" : undefined}
                        data-testid="todo-assign-title"
                    />

                    <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                        <span id="mx_TodoAssignDialog_contentLabel" style={HINT_STYLE}>
                            {_t("neboer|todo|content_label")}
                        </span>
                        <pre
                            role="textbox"
                            aria-readonly="true"
                            aria-multiline="true"
                            aria-labelledby="mx_TodoAssignDialog_contentLabel"
                            tabIndex={0}
                            data-testid="todo-assign-content"
                            style={CONTENT_STYLE}
                        >
                            {source.body}
                        </pre>
                    </div>

                    <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                        <Field
                            element="input"
                            type="datetime-local"
                            label={_t("neboer|todo|due_label")}
                            value={dueInput}
                            onChange={(event) => setDueInput(event.target.value)}
                            aria-invalid={formErrorField === "due" || undefined}
                            aria-describedby={
                                formErrorField === "due"
                                    ? "mx_TodoAssignDialog_dueHint mx_TodoAssignDialog_formError"
                                    : "mx_TodoAssignDialog_dueHint"
                            }
                            disabled={submitting}
                            data-testid="todo-assign-due"
                        />
                        <p id="mx_TodoAssignDialog_dueHint" style={HINT_STYLE}>
                            {_t("neboer|todo|due_hint")}
                        </p>
                    </div>

                    {formError && (
                        <div
                            id="mx_TodoAssignDialog_formError"
                            ref={formErrorRef}
                            role="alert"
                            tabIndex={-1}
                            data-testid="todo-assign-form-error"
                            style={ERROR_BOX_STYLE}
                        >
                            {formError}
                        </div>
                    )}
                </div>

                <DialogButtons
                    primaryButton={submitting ? _t("neboer|todo|submitting") : _t("neboer|todo|submit")}
                    hasCancel={true}
                    onCancel={onFinished}
                    primaryIsSubmit={true}
                    disabled={submitting}
                    primaryDisabled={!canSubmit}
                    focus={true}
                />
            </form>
        );
    } else {
        dialogBody = (
            <>
                <div id="mx_TodoAssignDialog_content" className="mx_Dialog_content">
                    <div role="alert" data-testid="todo-assign-not-assignable" style={ERROR_BOX_STYLE}>
                        {_t("neboer|todo|error_not_assignable")}
                    </div>
                </div>
                {closeButtons}
            </>
        );
    }

    return (
        <BaseDialog
            className="mx_TodoAssignDialog"
            title={_t("neboer|todo|title")}
            onFinished={onFinished}
            contentId="mx_TodoAssignDialog_content"
        >
            {dialogBody}
        </BaseDialog>
    );
};
