/** The optional native SDK is loaded only by explicit mobile initialization. */
declare module 'newrelic-react-native-agent' {
  const agent: import('../connectors/newrelic/mobile').NewRelicMobileAgent;
  export default agent;
}
