import {ImageSource, WMSImageSource} from '@loaders.gl/wms';

/**
 * Give Deck's WMSLayer an object that passes its runtime ImageSource check.
 * In loaders.gl 4.4 the configured WMSImageSource extends DataSource. Delegating
 * both requests to it preserves its WMS parameters, headers and response decoding.
 */
export class DeckWmsImageSource extends ImageSource {
    /** Bind the fully configured loaders.gl source to Deck's runtime base class. */
    constructor(private readonly source: WMSImageSource) { super(); }

    /** Preserve loaders.gl's capabilities request and metadata decoding. */
    getMetadata(): ReturnType<WMSImageSource['getMetadata']> {
        return this.source.getMetadata();
    }

    /** Fetch the viewport image using the source's WMS version, CRS and request headers. */
    getImage(parameters: Parameters<WMSImageSource['getImage']>[0]): ReturnType<WMSImageSource['getImage']> {
        return this.source.getImage(parameters);
    }
}
