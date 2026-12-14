import { OTPInput, OTPInputContext, REGEXP_ONLY_DIGITS } from "input-otp";
import * as React from "react";

import { cn } from "../lib/cn";

const InputOTP = React.forwardRef<
  React.ElementRef<typeof OTPInput>,
  React.ComponentPropsWithoutRef<typeof OTPInput>
>(({ className, containerClassName, ...props }, ref) => (
  <OTPInput
    ref={ref}
    containerClassName={cn(
      "flex items-center gap-2 has-[:disabled]:opacity-50",
      containerClassName,
    )}
    className={cn("disabled:cursor-not-allowed", className)}
    {...props}
  />
));
InputOTP.displayName = "InputOTP";

const InputOTPGroup = React.forwardRef<
  React.ElementRef<"div">,
  React.ComponentPropsWithoutRef<"div">
>(({ className, ...props }, ref) => (
  <div ref={ref} className={cn("flex items-center", className)} {...props} />
));
InputOTPGroup.displayName = "InputOTPGroup";

const InputOTPSlot = React.forwardRef<
  React.ElementRef<"div">,
  React.ComponentPropsWithoutRef<"div"> & { index: number }
>(({ index, className, ...props }, ref) => {
  const inputOTPContext = React.useContext(OTPInputContext);
  // `noUncheckedIndexedAccess` types this as possibly `undefined`; `index` always names a
  // real slot at runtime (every `InputOTPSlot` is rendered with an index below `maxLength`,
  // matching `inputOTPContext.slots`'s own length), so an out-of-range read here would be a
  // caller bug worth a loud crash, not a silent empty render.
  const slot = inputOTPContext.slots[index];
  if (!slot) {
    throw new Error(`InputOTPSlot: no slot at index ${index}`);
  }
  const { char, hasFakeCaret, isActive } = slot;

  return (
    <div
      ref={ref}
      aria-hidden="true"
      className={cn(
        "relative flex h-11 w-[min(10vw,2.5rem)] items-center justify-center rounded-xl border border-foreground/30 bg-background text-base font-medium tabular-nums shadow-xs/5 transition-[border-color,box-shadow] sm:w-11 dark:border-input dark:bg-input/32",
        isActive &&
          "z-10 border-foreground ring-2 ring-foreground/20 forced-colors:outline-2 forced-colors:outline-offset-1 forced-colors:outline-[Highlight]",
        className,
      )}
      {...props}
    >
      {char}
      {hasFakeCaret && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="h-4 w-px animate-caret-blink bg-foreground duration-slow" />
        </div>
      )}
    </div>
  );
});
InputOTPSlot.displayName = "InputOTPSlot";

const InputOTPSeparator = React.forwardRef<
  React.ElementRef<"div">,
  React.ComponentPropsWithoutRef<"div">
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    aria-hidden="true"
    className={cn(
      "flex select-none items-center justify-center px-1",
      className,
    )}
    {...props}
  >
    <div className="h-0.5 w-2.5 rounded-full bg-muted-foreground" />
  </div>
));
InputOTPSeparator.displayName = "InputOTPSeparator";

export function SegmentedOtpInput({
  id,
  value,
  onChange,
  onComplete,
  disabled,
  autoFocus,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  className,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  onComplete?: (value: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
  className?: string;
}) {
  const computedAriaLabel =
    ariaLabel ?? (id || ariaLabelledBy ? undefined : "Verification code");
  return (
    <InputOTP
      aria-describedby={ariaDescribedBy}
      aria-invalid={ariaInvalid}
      aria-label={computedAriaLabel}
      aria-labelledby={ariaLabelledBy}
      autoComplete="one-time-code"
      autoFocus={autoFocus}
      containerClassName={className}
      disabled={disabled}
      id={id}
      inputMode="numeric"
      maxLength={6}
      onChange={(next) => onChange(next.replace(/\D/g, "").slice(0, 6))}
      onComplete={onComplete}
      pasteTransformer={(pasted) => pasted.replace(/\D/g, "").slice(0, 6)}
      pattern={REGEXP_ONLY_DIGITS}
      value={value}
    >
      <InputOTPGroup className="gap-1.5">
        <InputOTPSlot index={0} />
        <InputOTPSlot index={1} />
        <InputOTPSlot index={2} />
      </InputOTPGroup>
      <InputOTPSeparator />
      <InputOTPGroup className="gap-1.5">
        <InputOTPSlot index={3} />
        <InputOTPSlot index={4} />
        <InputOTPSlot index={5} />
      </InputOTPGroup>
    </InputOTP>
  );
}

export { InputOTP, InputOTPGroup, InputOTPSeparator, InputOTPSlot };
