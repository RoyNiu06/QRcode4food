ALTER TABLE restaurants ADD COLUMN area TEXT NOT NULL DEFAULT 'cityu' CHECK (area IN ('cityu', 'cuhk'));
ALTER TABLE contributions ADD COLUMN area TEXT NOT NULL DEFAULT 'cityu' CHECK (area IN ('cityu', 'cuhk'));

-- Backfill entries explicitly identified as CUHK. Keep original names and detailed addresses.
UPDATE restaurants SET area='cuhk'
WHERE name || ' ' || name_zh_hant || ' ' || address || ' ' || address_zh_hant LIKE '%香港中文大学%'
   OR name || ' ' || name_zh_hant || ' ' || address || ' ' || address_zh_hant LIKE '%香港中文大學%'
   OR trim(name) LIKE 'CUHK%' OR trim(name_en) LIKE 'CUHK%'
   OR name_en || ' ' || address_en LIKE '%Chinese University of Hong Kong%'
   OR trim(address) LIKE 'CUHK%' OR trim(address_en) LIKE 'CUHK%';

UPDATE contributions SET area='cuhk'
WHERE restaurant_id IN (SELECT id FROM restaurants WHERE area='cuhk')
   OR (restaurant_id IS NULL AND (
       restaurant_name || ' ' || name_zh_hant || ' ' || address || ' ' || address_zh_hant LIKE '%香港中文大学%'
    OR restaurant_name || ' ' || name_zh_hant || ' ' || address || ' ' || address_zh_hant LIKE '%香港中文大學%'
    OR trim(restaurant_name) LIKE 'CUHK%' OR trim(name_en) LIKE 'CUHK%'
    OR name_en || ' ' || address_en LIKE '%Chinese University of Hong Kong%'
    OR trim(address) LIKE 'CUHK%' OR trim(address_en) LIKE 'CUHK%'
   ));
