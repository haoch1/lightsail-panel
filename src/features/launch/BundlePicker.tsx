import type { Catalog } from "../../../shared/types";
import Select from "../../components/ui/Select";
import { ControlSkeleton } from "../../components/ui/Skeleton";
import { compactBundleLabel } from "../../lib/bundle";

type Props = {
  bundles: Catalog["types"];
  value: string;
  onChange: (value: string) => void;
  loading?: boolean;
  id?: string;
  "aria-describedby"?: string;
};

function BundlePicker({
  bundles,
  value,
  onChange,
  loading,
  id,
  "aria-describedby": ariaDescribedBy,
}: Props) {
  if (loading) return <ControlSkeleton label="正在读取实例套餐" />;
  return (
    <Select
      id={id}
      aria-describedby={ariaDescribedBy}
      searchable
      aria-label="实例套餐"
      required
      className="bundle-select"
      menuClassName="bundle-menu"
      openFromStart
      value={value}
      disabled={!bundles.length}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="" disabled>
        选择套餐
      </option>
      {bundles.map((bundle) => (
        <option key={bundle.id} value={bundle.id}>
          {compactBundleLabel(bundle)}
        </option>
      ))}
    </Select>
  );
}

BundlePicker.acceptsFieldProps = true;

export default BundlePicker;
