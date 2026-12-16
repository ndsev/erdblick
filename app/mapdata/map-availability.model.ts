/** A catalogue failure that inspection can present without parsing exception text. */
export class MapAvailabilityError extends Error {
    /** Preserve the unavailable target and cause category for inspection consumers. */
    constructor(readonly mapId: string, readonly reason: 'map' | 'layer' | 'datasource' | 'catalogue', message: string) {
        super(message);
        this.name = 'MapAvailabilityError';
    }
}
