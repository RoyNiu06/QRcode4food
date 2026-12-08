import { isRestaurantArea, RESTAURANT_AREAS, type RestaurantArea } from "../shared/restaurant-areas";
import { useLocale } from "./locale";

export function RestaurantAreaField({ value, onChange, disabled }: {
  value: RestaurantArea;
  onChange: (value: RestaurantArea) => void;
  disabled?: boolean;
}) {
  const { t } = useLocale();
  return <label className="field">
    {t("所属地点")}
    <select value={value} disabled={disabled} onChange={event => {
      const next = event.target.value;
      if (isRestaurantArea(next)) onChange(next);
    }}>
      {Object.entries(RESTAURANT_AREAS).map(([id, label]) =>
        <option key={id} value={id}>{t(label)}</option>)}
    </select>
  </label>;
}
