import type { ReactNode } from "react";
import { cloneElement, isValidElement, useId } from "react";
import Select from "./Select";
import { Input } from "./Input";
import TimePicker from "./TimePicker";
import { ignoreAutofill } from "../../lib/input-autofill";
export function Field({
  label,
  help,
  children,
}: {
  label: string;
  help?: string;
  children: ReactNode;
}) {
  const id = useId();
  const acceptsFieldProps =
    isValidElement(children) &&
    ((typeof children.type === "string" &&
      ["input", "select", "textarea"].includes(children.type)) ||
      children.type === Select ||
      children.type === Input ||
      children.type === TimePicker ||
      (typeof children.type === "function" &&
        "acceptsFieldProps" in children.type &&
        Boolean(
          (children.type as { acceptsFieldProps?: boolean }).acceptsFieldProps,
        )));
  const control = acceptsFieldProps
    ? cloneElement(
        children as React.ReactElement<{
          id?: string;
          "aria-describedby"?: string;
          type?: string;
        }>,
        {
          ...(typeof children.type === "string" &&
          ["input", "textarea"].includes(children.type)
            ? ignoreAutofill
            : {}),
          id,
          "aria-describedby": help ? id + "-help" : undefined,
        },
      )
    : children;
  return (
    <div className="field">
      <label htmlFor={acceptsFieldProps ? id : undefined}>{label}</label>
      {control}
      {help && <small id={id + "-help"}>{help}</small>}
    </div>
  );
}
