/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import React, { useCallback, useEffect, useId, useRef, useState } from "react";

import { _t } from "../../../languageHandler";
import {
    getSearchMsgTypeLabelKey,
    isValidMatrixUserId,
    SEARCH_MSGTYPES,
    type SearchFilters,
    type SearchMsgType,
} from "../../../utils/SearchFilters";

interface Props {
    /** 当前筛选条件（受控）。 */
    filters: SearchFilters;
    /** 筛选条件变化时回调；调用方应重置分页并重新发起搜索。 */
    onChange: (filters: SearchFilters) => void;
    /** 可选的面板 DOM id，供外部 aria-controls 引用。 */
    id?: string;
}

/** 发送者输入防抖时间（毫秒），避免每输入一个字符就发起一次搜索。 */
const SENDER_DEBOUNCE_MS = 300;

/**
 * 搜索筛选面板：发送者用户 ID、消息类型多选、日期范围。
 *
 * 日期输入使用浏览器本地日期，转换为 epoch 毫秒时按本地时区取当天起止边界。
 */
const SearchFiltersPanel: React.FC<Props> = ({ filters, onChange, id }) => {
    const [senderDraft, setSenderDraft] = useState(filters.sender);
    const [dateFromDraft, setDateFromDraft] = useState(filters.dateFrom ?? "");
    const [dateToDraft, setDateToDraft] = useState(filters.dateTo ?? "");
    // 使用 ref 读取最新 props，避免防抖定时器持有过期闭包
    const filtersRef = useRef(filters);
    filtersRef.current = filters;
    const timerRef = useRef<number | null>(null);

    // 避免多个 RoomView/筛选面板同时挂载时产生重复的固定 DOM id
    const uid = useId();
    const senderId = `${uid}-sender`;
    const senderHintId = `${uid}-sender-hint`;
    const senderErrorId = `${uid}-sender-error`;
    const fromId = `${uid}-from`;
    const toId = `${uid}-to`;
    const dateErrorId = `${uid}-date-error`;

    const clearPendingTimer = useCallback((): void => {
        if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
            timerRef.current = null;
        }
    }, []);

    useEffect(() => clearPendingTimer, [clearPendingTimer]);

    // 外部清空/重置筛选时取消待执行的防抖定时器并同步草稿，
    // 避免旧定时器在 Clear filters 之后把旧输入写回筛选条件。
    useEffect(() => {
        clearPendingTimer();
        setSenderDraft(filters.sender);
        setDateFromDraft(filters.dateFrom ?? "");
        setDateToDraft(filters.dateTo ?? "");
    }, [filters, clearPendingTimer]);

    const senderTrimmed = senderDraft.trim();
    const senderInvalid = senderTrimmed !== "" && !isValidMatrixUserId(senderTrimmed);
    const dateRangeInvalid = dateFromDraft !== "" && dateToDraft !== "" && dateFromDraft > dateToDraft;

    // 合并当前有效的日期草稿，避免修改其他筛选项时丢掉尚未提交的日期
    const withValidDateDrafts = useCallback(
        (base: SearchFilters): SearchFilters => ({
            ...base,
            dateFrom: dateRangeInvalid ? base.dateFrom : dateFromDraft || null,
            dateTo: dateRangeInvalid ? base.dateTo : dateToDraft || null,
        }),
        [dateRangeInvalid, dateFromDraft, dateToDraft],
    );

    const commitSender = useCallback(
        (value: string): void => {
            clearPendingTimer();
            const sender = value.trim();
            // 无效的 Matrix 用户 ID 不提交
            if (sender !== "" && !isValidMatrixUserId(sender)) return;
            if (sender === filtersRef.current.sender) return;
            onChange(withValidDateDrafts({ ...filtersRef.current, sender }));
        },
        [clearPendingTimer, onChange, withValidDateDrafts],
    );

    const onSenderChange = (ev: React.ChangeEvent<HTMLInputElement>): void => {
        const value = ev.currentTarget.value;
        setSenderDraft(value);
        clearPendingTimer();
        const trimmed = value.trim();
        // 无效输入只显示行内错误，不安排提交
        if (trimmed !== "" && !isValidMatrixUserId(trimmed)) return;
        timerRef.current = window.setTimeout(() => commitSender(value), SENDER_DEBOUNCE_MS);
    };

    const onSenderKeyDown = (ev: React.KeyboardEvent<HTMLInputElement>): void => {
        if (ev.key === "Enter") {
            ev.preventDefault();
            commitSender(senderDraft);
        }
    };

    const onSenderBlur = (): void => {
        commitSender(senderDraft);
    };

    const toggleMsgType = (msgtype: SearchMsgType): void => {
        const selected = new Set(filtersRef.current.msgtypes);
        if (selected.has(msgtype)) {
            selected.delete(msgtype);
        } else {
            selected.add(msgtype);
        }
        // 保留已输入且合法的发送者草稿，避免点击消息类型时丢失发送者输入
        const sender = senderDraft.trim();
        const senderToEmit = sender !== "" && isValidMatrixUserId(sender) ? sender : filtersRef.current.sender;
        onChange(
            withValidDateDrafts({
                ...filtersRef.current,
                sender: senderToEmit,
                msgtypes: SEARCH_MSGTYPES.filter((m) => selected.has(m)),
            }),
        );
    };

    const onFromDateChange = (ev: React.ChangeEvent<HTMLInputElement>): void => {
        const nextFrom = ev.currentTarget.value;
        setDateFromDraft(nextFrom);
        // 倒置日期范围不提交，保留草稿以展示行内错误
        if (nextFrom !== "" && dateToDraft !== "" && nextFrom > dateToDraft) return;
        onChange({
            ...filtersRef.current,
            dateFrom: nextFrom || null,
            dateTo: dateToDraft || null,
        });
    };

    const onToDateChange = (ev: React.ChangeEvent<HTMLInputElement>): void => {
        const nextTo = ev.currentTarget.value;
        setDateToDraft(nextTo);
        // 倒置日期范围不提交，保留草稿以展示行内错误
        if (dateFromDraft !== "" && nextTo !== "" && dateFromDraft > nextTo) return;
        onChange({
            ...filtersRef.current,
            dateFrom: dateFromDraft || null,
            dateTo: nextTo || null,
        });
    };

    const senderDescribedBy = senderInvalid ? `${senderHintId} ${senderErrorId}` : senderHintId;

    return (
        <div id={id} className="mx_SearchFiltersPanel" role="group" aria-label={_t("room|search|filters_panel_label")}>
            <div className="mx_SearchFiltersPanel_row">
                <label className="mx_SearchFiltersPanel_field" htmlFor={senderId}>
                    <span>{_t("room|search|filter_sender_label")}</span>
                    <input
                        id={senderId}
                        type="text"
                        value={senderDraft}
                        placeholder={_t("room|search|filter_sender_placeholder")}
                        aria-label={_t("room|search|filter_sender_label")}
                        aria-describedby={senderDescribedBy}
                        aria-invalid={senderInvalid}
                        autoComplete="off"
                        onChange={onSenderChange}
                        onKeyDown={onSenderKeyDown}
                        onBlur={onSenderBlur}
                    />
                </label>
                <p id={senderHintId} className="mx_SearchFiltersPanel_hint">
                    {_t("room|search|filter_sender_hint")}
                </p>
            </div>
            {senderInvalid ? (
                <p
                    id={senderErrorId}
                    className="mx_SearchFiltersPanel_error"
                    role="alert"
                    data-testid="search-filter-sender-error"
                >
                    {_t("room|search|filter_sender_invalid")}
                </p>
            ) : null}

            <fieldset className="mx_SearchFiltersPanel_fieldset">
                <legend>{_t("room|search|filter_message_type_label")}</legend>
                <div className="mx_SearchFiltersPanel_checkboxes">
                    {SEARCH_MSGTYPES.map((msgtype) => (
                        <label key={msgtype} className="mx_SearchFiltersPanel_checkbox">
                            <input
                                type="checkbox"
                                checked={filters.msgtypes.includes(msgtype)}
                                onChange={() => toggleMsgType(msgtype)}
                            />
                            <span>{_t(getSearchMsgTypeLabelKey(msgtype))}</span>
                        </label>
                    ))}
                </div>
            </fieldset>

            <fieldset className="mx_SearchFiltersPanel_fieldset">
                <legend>{_t("room|search|filter_date_range_label")}</legend>
                <div className="mx_SearchFiltersPanel_dates">
                    <label className="mx_SearchFiltersPanel_field" htmlFor={fromId}>
                        <span>{_t("room|search|filter_from_date")}</span>
                        <input
                            id={fromId}
                            type="date"
                            value={dateFromDraft}
                            aria-label={_t("room|search|filter_from_date")}
                            aria-invalid={dateRangeInvalid}
                            aria-describedby={dateRangeInvalid ? dateErrorId : undefined}
                            onChange={onFromDateChange}
                        />
                    </label>
                    <label className="mx_SearchFiltersPanel_field" htmlFor={toId}>
                        <span>{_t("room|search|filter_to_date")}</span>
                        <input
                            id={toId}
                            type="date"
                            value={dateToDraft}
                            aria-label={_t("room|search|filter_to_date")}
                            aria-invalid={dateRangeInvalid}
                            aria-describedby={dateRangeInvalid ? dateErrorId : undefined}
                            onChange={onToDateChange}
                        />
                    </label>
                </div>
                {dateRangeInvalid ? (
                    <p
                        id={dateErrorId}
                        className="mx_SearchFiltersPanel_error"
                        role="alert"
                        data-testid="search-filter-date-error"
                    >
                        {_t("room|search|filter_date_range_invalid")}
                    </p>
                ) : null}
                <p className="mx_SearchFiltersPanel_hint">{_t("room|search|filter_timezone_hint")}</p>
            </fieldset>

            <p className="mx_SearchFiltersPanel_hint" data-testid="search-filters-local-index-hint">
                {_t("room|search|filter_local_index_hint")}
            </p>
        </div>
    );
};

export default SearchFiltersPanel;
