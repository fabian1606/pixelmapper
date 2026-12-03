/**
 * `connector-dmx-usb` — USB DMX interfaces (catalog extension, ADR §5.9):
 * the Enttec DMX USB Pro (and compatibles) and the Enttec Open DMX USB
 * (and other FTDI based interfaces without a controller). One connector
 * type; the interface type is detected when the port opens. Interfaces
 * that are plugged in are offered on the Connectors page, and a connector
 * finds its interface again on the next app start.
 */
import { defineConnector, defineExtension } from '@pixelmapper/extension-api';
import { DmxUsbConnector } from './dmx-usb-connector';
import DmxUsbSettings from './components/DmxUsbSettings.vue';
import DmxUsbSuggestions from './components/DmxUsbSuggestions.vue';

export default defineExtension({
  id: 'connector-dmx-usb',
  version: '1.1.0',
  apiVersion: '^1.14.0',
  displayName: 'USB DMX interfaces',
  description: 'Outputs one universe through an Enttec DMX USB Pro or Open DMX USB interface (and compatibles).',
  contributes: {
    connectors: [
      defineConnector({
        type: 'dmx-usb',
        label: 'USB DMX interface (Enttec)',
        icon: 'usb',
        description: 'Enttec DMX USB Pro or Open DMX USB (and compatibles) over a serial port; outputs one universe.',
        direction: 'output',
        create: id => new DmxUsbConnector(id),
        fromConfig: (id, config) => DmxUsbConnector.fromConfig(id, config),
        settings: DmxUsbSettings,
      }),
    ],
    slots: [
      // Plugged-in interfaces without a connector, above the output connectors.
      { slot: 'connections/outputs:before', component: DmxUsbSuggestions },
    ],
  },
});
