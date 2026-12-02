"use client";

import { useRef, useState, type FormEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Clock3 } from "lucide-react";
import type { CheckoutPreview } from "@/store/features/attendance/contracts";
import { Modal } from "./modal";
import { duration, ErrorNotice } from "./ui";
import styles from "./attendance-workspace.module.css";

export function OvertimeReasonDialog({
  preview,
  error,
  onClose,
  onSubmit,
}: {
  preview: CheckoutPreview;
  error: string;
  onClose: () => void;
  onSubmit: (reason: string) => Promise<void>;
}) {
  const t = useTranslations("employee");
  const locale = useLocale();
  const [reason, setReason] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const timestamp = (value: string) =>
    new Date(value).toLocaleString(locale, { timeZone: preview.timezone });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const trimmed = reason.trim();
    if ([...trimmed].length < 10 || trimmed.length > 1000) {
      setInvalid(true);
      input.current?.focus();
      return;
    }
    submitting.current = true;
    setBusy(true);
    try {
      await onSubmit(trimmed);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <Modal title={t("overtimeReason.title")} close={() => !busy && onClose()}>
      <form onSubmit={submit} aria-busy={busy}>
        <p className="muted" id="overtime-reason-description">
          {t("overtimeReason.description")}
        </p>
        <div className={styles.durationCard}>
          <div>
            <p>{t("overtimeReason.extraDuration")}</p>
            <strong>{duration(preview.extraMinutes, locale)}</strong>
            <small>{t("overtimeReason.approvalHint")}</small>
          </div>
          <Clock3 size={24} aria-hidden="true" />
        </div>
        <dl className={styles.summaryGrid}>
          <div className={styles.summaryItem}>
            <dt>{t("columns.employee")}</dt>
            <dd>{preview.employeeName}</dd>
          </div>
          <div className={styles.summaryItem}>
            <dt>{t("columns.timezone")}</dt>
            <dd>{preview.timezone}</dd>
          </div>
          {preview.scheduledStartAt && (
            <div className={styles.summaryItem}>
              <dt>{t("columns.scheduledStart")}</dt>
              <dd>{timestamp(preview.scheduledStartAt)}</dd>
            </div>
          )}
          <div className={styles.summaryItem}>
            <dt>{t("overtimeReason.scheduledEnd")}</dt>
            <dd>{timestamp(preview.scheduledEndAt)}</dd>
          </div>
          <div className={styles.summaryItem}>
            <dt>{t("overtimeReason.checkoutPreview")}</dt>
            <dd>{timestamp(preview.serverTime)}</dd>
          </div>
          {preview.requiredWorkMinutes !== undefined && (
            <div className={styles.summaryItem}>
              <dt>{t("overtimeReason.regularTarget")}</dt>
              <dd>{duration(preview.requiredWorkMinutes, locale)}</dd>
            </div>
          )}
          {preview.regularWorkedMinutes !== undefined && (
            <div className={styles.summaryItem}>
              <dt>{t("overtimeReason.regularWorked")}</dt>
              <dd>{duration(preview.regularWorkedMinutes, locale)}</dd>
            </div>
          )}
          {preview.unpaidBreakMinutes !== undefined && (
            <div className={styles.summaryItem}>
              <dt>{t("overtimeReason.unpaidBreak")}</dt>
              <dd>{duration(preview.unpaidBreakMinutes, locale)}</dd>
            </div>
          )}
        </dl>
        <p className={styles.note}>{t("overtimeReason.eligibilityHint")}</p>
        <p className={styles.note}>{t("overtimeReason.previewNote")}</p>
        <ErrorNotice message={invalid ? t("overtimeReason.required") : error} />
        <div className="field">
          <label htmlFor="checkout-overtime-reason">
            {t("overtimeReason.reason")}
          </label>
          <textarea
            ref={input}
            id="checkout-overtime-reason"
            name="overtimeReason"
            required
            minLength={10}
            maxLength={1000}
            rows={4}
            value={reason}
            disabled={busy}
            aria-invalid={invalid || undefined}
            aria-describedby="overtime-reason-description overtime-reason-limit"
            placeholder={t("overtimeReason.placeholder")}
            onChange={(event) => {
              setReason(event.target.value);
              setInvalid(false);
            }}
          />
          <small id="overtime-reason-limit">
            {t("overtimeReason.characters", { count: reason.length })}
          </small>
        </div>
        <div className={styles.formFooter}>
          <p className={styles.note}>{t("overtimeReason.cancelHint")}</p>
          <div className={`form-actions ${styles.formActions}`}>
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={onClose}
            >
              {t("common.cancel")}
            </button>
            <button className="button" type="submit" disabled={busy}>
              {busy ? t("common.saving") : t("overtimeReason.submit")}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
