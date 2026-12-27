import { setDefaultBridge } from '../api/bridge';
import { createMockNativeBridge } from './mockBridge';

setDefaultBridge(createMockNativeBridge());
