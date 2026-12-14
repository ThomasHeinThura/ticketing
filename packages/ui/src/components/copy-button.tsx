"use client";

import { CheckIcon, CopyIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "../lib/cn";
import { copyToClipboard } from "../lib/copy-to-clipboard";
import { Button, type ButtonProps } from "./button";

const COPY_FEEDBACK_MS = 1500;

export type CopyButtonProps = Omit<ButtonProps, "value" | "onClick"> & {
  value: string;
  label?: string;
  copiedLabel?: string;
  copyFailedLabel?: string;
  onCopied?: (value: string) => void;
  onError?: (error: unknown) => void;
};

/**
 * Tactile copy-to-clipboard button with 1500ms semantic checkmark confirmation
 * and an accessible live-region announcement outside the button element.
 */
export function CopyButton({
  value,
  label = "Copy",
  copiedLabel = "Copied",
  copyFailedLabel = "Copy failed",
  onCopied,
  onError,
  children,
  className,
  variant = "outline",
  size = "sm",
  disabled,
  ...props
}: CopyButtonProps) {
  const [status, setStatus] = useState<"idle" | "copied" | "error">("idle");
  const [prevValue, setPrevValue] = useState(value);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mountedRef = useRef(true);
  const request = useRef(0);

  if (prevValue !== value) {
    request.current++;
    setPrevValue(value);
    clearTimeout(timerRef.current);
    setStatus("idle");
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(timerRef.current);
    };
  }, []);

  async function handleCopy() {
    if (disabled || !value) return;
    const current = ++request.current;
    try {
      if (!(await copyToClipboard(value))) {
        throw new Error("Clipboard API unavailable");
      }
      if (!mountedRef.current || current !== request.current) return;
      clearTimeout(timerRef.current);
      setStatus("copied");
      onCopied?.(value);
      timerRef.current = setTimeout(() => {
        if (mountedRef.current) setStatus("idle");
      }, COPY_FEEDBACK_MS);
    } catch (error) {
      if (!mountedRef.current || current !== request.current) return;
      clearTimeout(timerRef.current);
      setStatus("error");
      onError?.(error);
    }
  }

  const copied = status === "copied";
  const accessibleName = props["aria-label"] ?? (children ? undefined : label);

  return (
    <>
      <Button
        {...props}
        aria-label={accessibleName}
        className={cn(className)}
        data-copied={copied ? "true" : undefined}
        disabled={disabled || !value}
        onClick={() => void handleCopy()}
        size={size}
        variant={variant}
      >
        {copied ? (
          <CheckIcon aria-hidden="true" className="text-success-foreground" />
        ) : (
          <CopyIcon aria-hidden="true" />
        )}
        {children ?? (
          <span className="inline-grid">
            <span
              className="col-start-1 row-start-1 invisible"
              aria-hidden="true"
            >
              {label}
            </span>
            <span
              className="col-start-1 row-start-1 invisible"
              aria-hidden="true"
            >
              {copiedLabel}
            </span>
            <span className="col-start-1 row-start-1">
              {copied ? copiedLabel : label}
            </span>
          </span>
        )}
      </Button>
      <span aria-live="polite" className="sr-only">
        {status === "copied"
          ? copiedLabel
          : status === "error"
            ? copyFailedLabel
            : ""}
      </span>
    </>
  );
}
