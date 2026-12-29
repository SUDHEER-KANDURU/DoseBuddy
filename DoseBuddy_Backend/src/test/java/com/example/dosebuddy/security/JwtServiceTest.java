package com.example.dosebuddy.security;

import org.junit.jupiter.api.Test;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.Date;

import static org.assertj.core.api.Assertions.assertThat;

class JwtServiceTest {
    @Test
    void renewingRefreshTokenKeepsOriginalSessionEnd() {
        JwtService service = new JwtService();
        ReflectionTestUtils.setField(service, "secretKey", "a-test-secret-that-is-long-enough-for-hs256");
        ReflectionTestUtils.setField(service, "refreshTokenExpiration", 30L * 24 * 60 * 60 * 1000);
        com.example.dosebuddy.model.User patient = new com.example.dosebuddy.model.User();
        patient.setId(1L);
        patient.setEmail("patient@example.com");
        patient.setRole("PATIENT");
        UserDetails user = new UserPrincipal(patient);

        String original = service.generateRefreshToken(user);
        String renewed = service.renewRefreshToken(user, original);
        Long originalStart = service.extractClaim(original, claims -> claims.get("sessionStartedAt", Long.class));
        Long renewedStart = service.extractClaim(renewed, claims -> claims.get("sessionStartedAt", Long.class));
        Date originalEnd = service.extractClaim(original, claims -> claims.getExpiration());
        Date renewedEnd = service.extractClaim(renewed, claims -> claims.getExpiration());

        assertThat(renewedStart).isEqualTo(originalStart);
        assertThat(renewedEnd).isEqualTo(originalEnd);
        assertThat(service.isRefreshToken(renewed)).isTrue();
    }
}
