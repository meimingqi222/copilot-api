export interface CatalogEntry {
  id: string
  name: string
  vendor: string
  supportedEndpoints: Array<string>
  pickerEnabled?: boolean
  upstreamId?: string
  /** 上游声明的思考档位（弱到强），缺省不公布。 */
  efforts?: Array<string>
}
