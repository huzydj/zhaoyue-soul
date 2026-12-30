# @zhaoyue-soul/addon-sensor-example

A clean, minimal reference plugin showing how to connect external room sensors, Home Assistant entities, or a custom digital-twin state store into **zhaoyue-soul** via `gateway.registerSensorProvider(...)`.

> By design, **zhaoyue-soul** does **not** hardcode personal Home Assistant database paths, sensor entity IDs, or specific smart-home layouts in core. Instead, external hardware integrations register through the extension interface documented in [`docs/SENSOR-EXTENSION.md`](../../docs/SENSOR-EXTENSION.md).

## Usage

Enable in `state/profiles/<profile>/cordis.patch.yml`:

```yaml
plugins:
  file:///path/to/zhaoyue-soul/addons/sensor-provider-example/index.mjs:
    id: room-climate
    title: Living Room Climate
    dbFile: /path/to/homeassistant/home-assistant_v2.db
    staleAfterMinutes: 90
    sensors:
      temperature:
        entityId: sensor.living_room_temperature
        label: 室内温度
        unit: "°C"
      humidity:
        entityId: sensor.living_room_humidity
        label: 室内湿度
        unit: "%"
```

Once registered:

- The Web Dashboard automatically renders the sensor card via `GET /sensors/state`.
- The panel uses `gateway.extensions.readSensors(signal)` for full readings. The older `label` setting also works for the card title.
- The drawing addon uses `gateway.extensions.readEnvironment(signal)` for recent, numeric climate values. Supply temperatures in °C and relative humidity as percentages. Entity IDs and free-form summaries stay out of the drawing brief.
- The read-only `room_sensors` tool checks the current owner's turn on each call. Bilibili turns have no execution rights. Set `exposeTool: false` to keep panel and environment readings available without exposing a tool.
