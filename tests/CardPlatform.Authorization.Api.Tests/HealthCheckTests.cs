using System.Net;

using CardPlatform.Authorization.Api.Tests.Infrastructure;

using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;

namespace CardPlatform.Authorization.Api.Tests;

[Collection(AuthorizationApiCollectionFixture.Name)]
public class HealthCheckTests(AuthorizationApiFactory factory)
{
    [Fact]
    public async Task Health_endpoint_returns_ok()
    {
        var client = factory.CreateClient();

        var response = await client.GetAsync("/health");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }

    [Theory]
    [InlineData("/health")]
    [InlineData("/alive")]
    public async Task Health_endpoints_return_ok_in_production_when_the_flag_exposes_them(string path)
    {
        using var production = InProduction(exposeEndpoints: true);
        var client = production.CreateClient();

        var response = await client.GetAsync(path);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }

    [Theory]
    [InlineData("/health")]
    [InlineData("/alive")]
    public async Task Health_endpoints_are_not_mapped_in_production_without_the_flag(string path)
    {
        using var production = InProduction(exposeEndpoints: false);
        var client = production.CreateClient();

        var response = await client.GetAsync(path);

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }

    private WebApplicationFactory<Program> InProduction(bool exposeEndpoints)
    {
        return factory.WithWebHostBuilder(builder =>
        {
            builder.UseEnvironment("Production");
            if (exposeEndpoints)
            {
                builder.UseSetting("HealthChecks:ExposeEndpoints", "true");
            }
        });
    }
}
