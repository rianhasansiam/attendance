"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useAppDispatch } from "@/store/hooks";
import { isAmbiguousWrite } from "@/lib/client/attendance-ceremony";
import {
  applyConfirmedOvertimeRequest,
  attendanceApi,
  useSubmitOvertimeRequestMutation,
} from "@/store/features/attendance/api";
import type { AttendanceRecord } from "@/store/features/attendance/contracts";
import { useEmployeeError, useEmployeeMessage } from "./employee-feedback";
import { OvertimeReasonDialog } from "./overtime-reason-dialog";
import { ErrorNotice, Notice, type DataRow } from "./ui";

export function canRequestOvertime(record: DataRow | AttendanceRecord) {
  return Boolean(
    record.id &&
    record.ruleVersion === 2 &&
    record.checkInAt &&
    record.checkOutAt &&
    record.scheduledEndAt &&
    typeof record.extraWorkedMinutes === "number" &&
    record.extraWorkedMinutes > 60 &&
    !record.overtimeRequestStatus &&
    !record.overtimeRequestId,
  );
}

export function PostCheckoutOvertimeButton({
  record,
  open,
  disabled,
}: {
  record: DataRow | AttendanceRecord;
  open(record: DataRow | AttendanceRecord): void;
  disabled?: boolean;
}) {
  const t = useTranslations("employee");
  return canRequestOvertime(record) ? (
    <button
      type="button"
      className="button small secondary"
      disabled={disabled}
      onClick={() => open(record)}
    >
      {t("postCheckout.action")}
    </button>
  ) : null;
}

export function usePostCheckoutOvertime() {
  const t = useTranslations("employee");
  const dispatch = useAppDispatch();
  const [submitRequest, { isLoading }] = useSubmitOvertimeRequestMutation();
  const [record, setRecord] = useState<AttendanceRecord | null>(null);
  const [locked, setLocked] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useEmployeeError();
  const [message, setMessage] = useEmployeeMessage();
  const active = useRef(true);
  const generation = useRef(0);
  const write = useRef<{ abort(): void } | null>(null);
  const read = useRef<{ abort(): void } | null>(null);
  useEffect(() => {
    active.current = true;
    const startedGeneration = generation.current;
    return () => {
      active.current = false;
      generation.current = startedGeneration + 1;
      write.current?.abort();
      read.current?.abort();
      write.current = null;
      read.current = null;
      setRecord(null);
      setRefreshing(false);
      setLocked(false);
    };
  }, []);

  async function refreshRecord() {
    if (!record || read.current || write.current) return;
    const started = generation.current;
    setRefreshing(true);
    try {
      const day = record.attendanceDate.slice(0, 10);
      const request = dispatch(
        attendanceApi.endpoints.employeeHistory.initiate(
          { page: 1, from: day, to: day },
          { forceRefetch: true, subscribe: false },
        ),
      );
      read.current = request;
      const history = await request.unwrap();
      if (!active.current || generation.current !== started) return;
      const current = history.records.find((row) => row.id === record.id);
      if (!current) {
        setError({ key: "postCheckout.refreshFailed" });
        return;
      }
      if (current.overtimeRequestStatus || current.overtimeRequestId) {
        await dispatch(applyConfirmedOvertimeRequest(current));
        if (!active.current || generation.current !== started) return;
        setRecord(null);
        setError("");
        setMessage("postCheckout.alreadySent");
      } else if (!canRequestOvertime(current)) {
        setRecord(null);
        setError({ key: "postCheckout.noLongerEligible" });
      } else {
        setRecord(current);
        setLocked(false);
        setError("");
      }
    } catch (failure) {
      if (active.current && generation.current === started) setError(failure);
    } finally {
      if (generation.current === started) {
        read.current = null;
        if (active.current) setRefreshing(false);
      }
    }
  }

  async function submit(reason: string) {
    if (!record?.id || locked || write.current || read.current) return;
    const started = generation.current;
    setError("");
    setMessage("");
    try {
      const request = submitRequest({ attendanceId: record.id, reason });
      write.current = request;
      const result = await request.unwrap();
      if (!active.current || generation.current !== started) return;
      await dispatch(applyConfirmedOvertimeRequest(result));
      if (!active.current || generation.current !== started) return;
      setRecord(null);
      setMessage("postCheckout.submitted");
    } catch (failure) {
      if (!active.current || generation.current !== started) return;
      setError(failure);
      const code =
        failure && typeof failure === "object" && "code" in failure
          ? failure.code
          : "";
      if (
        isAmbiguousWrite(failure) ||
        [
          "OVERTIME_ALREADY_REQUESTED",
          "OVERTIME_NOT_ELIGIBLE",
          "ATTENDANCE_CHANGED",
        ].includes(String(code))
      ) {
        setLocked(true);
      }
    } finally {
      if (generation.current === started) write.current = null;
    }
  }

  return {
    busy: isLoading || refreshing,
    open(target: DataRow | AttendanceRecord) {
      if (!canRequestOvertime(target) || write.current || read.current) return;
      setRecord(target as AttendanceRecord);
      setLocked(false);
      setError("");
      setMessage("");
    },
    feedback: (
      <>
        {!record && <ErrorNotice message={error} />}
        {message && <Notice notify>{message}</Notice>}
      </>
    ),
    dialog: record ? (
      <OvertimeReasonDialog
        key={record.id}
        mode="request"
        locked={locked || refreshing}
        onRefresh={() => void refreshRecord()}
        preview={{
          attendanceId: record.id!,
          employeeName: t("postCheckout.employee"),
          scheduledStartAt: record.scheduledStartAt || undefined,
          scheduledEndAt: record.scheduledEndAt!,
          serverTime: record.checkOutAt!,
          extraMinutes: record.extraWorkedMinutes!,
          eligible: true,
          timezone: record.timezone || "Asia/Dhaka",
          requiredWorkMinutes: record.requiredWorkMinutes ?? undefined,
          unpaidBreakMinutes: record.unpaidBreakMinutes ?? undefined,
          workedMinutes: record.workedMinutes,
          regularWorkedMinutes: record.regularWorkedMinutes ?? undefined,
          creditedWorkMinutes: record.creditedWorkMinutes,
          creditedArrivalMinutes: record.creditedArrivalMinutes,
          creditedStartAt: record.creditedStartAt,
        }}
        error={
          locked ? `${error} ${t("postCheckout.refreshBeforeRetry")}` : error
        }
        onClose={() => {
          if (!write.current && !read.current) setRecord(null);
        }}
        onSubmit={submit}
      />
    ) : null,
  };
}
