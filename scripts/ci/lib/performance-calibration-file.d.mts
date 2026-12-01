import type {
  Calibration,
  CalibrationState,
} from "./performance-calibration.mjs";

export declare const JOB_CALIBRATION_STATES: readonly CalibrationState[];
export declare function calibrateJobOnce(options: {
  file: string;
  measureBatch: (state: CalibrationState) => Promise<number[]>;
  log?: (line: string) => void;
}): Promise<Record<CalibrationState, Calibration>>;
export declare function loadJobCalibrations(
  file: string | undefined,
): Record<CalibrationState, Calibration>;
