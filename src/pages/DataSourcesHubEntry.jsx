import {getProductCatalogApiConfig} from "../utils/productCatalogApi.js";
import DataSourcesHubPage from "./DataSourcesHubPage.jsx";
import LiveDataSourcesHub from "./LiveDataSourcesHub.jsx";
import {dataSourcesStyles} from "./dataSourcesHubStyles.js";

export default function DataSourcesHubEntry() {
  return getProductCatalogApiConfig().configured ? <LiveDataSourcesHub styles={dataSourcesStyles}/> : <DataSourcesHubPage/>;
}
