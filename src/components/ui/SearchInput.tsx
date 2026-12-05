import { Search, X } from "lucide-react";
import { ignoreAutofill } from "../../lib/input-autofill";
export function SearchInput({
  value,
  onChange,
  placeholder = "搜索名称、实例 ID 或 IP…",
  ariaLabel = "搜索资源",
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  ariaLabel?: string;
}) {
  return (
    <div className="search">
      <Search size={15} aria-hidden="true" />
      <input
        {...ignoreAutofill}
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      {value && (
        <button
          type="button"
          className="icon-button"
          aria-label="清除搜索"
          onClick={() => onChange("")}
        >
          <X size={13} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
