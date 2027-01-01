-- Why a device has no value of a metric although it answered.
alter table device_values add column if not exists rejected jsonb;
