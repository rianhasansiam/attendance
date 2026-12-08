import type { Prisma } from "@prisma/client";

// Display reads remain dynamic; avoid retrieving GPS, IP or credential evidence.
export const attendanceDisplaySelect = {
  id: true,
  attendanceDate: true,
  checkInAt: true,
  checkOutAt: true,
  status: true,
  lateMinutes: true,
  lateReason: true,
  workedMinutes: true,
  overtimeMinutes: true,
  scheduledStartAt: true,
  scheduledEndAt: true,
  ruleVersion: true,
  requiredWorkMinutes: true,
  unpaidBreakMinutes: true,
  halfDayThresholdMinutes: true,
  shiftTimezone: true,
  shift: {
    select: {
      timezone: true,
      startTime: true,
      endTime: true,
      graceMinutes: true,
      halfDayThreshold: true,
      unpaidBreakMinutes: true,
    },
  },
  lateApproval: {
    select: {
      id: true,
      status: true,
      checkInAt: true,
      scheduledStartAt: true,
      lateMinutes: true,
    },
  },
  overtimeRequest: true,
} satisfies Prisma.AttendanceSelect;
